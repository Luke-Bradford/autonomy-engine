/**
 * What the studio SERVICE is and how to operate it — shared by `service.mjs`
 * (the CLI) and, through its `info`/`start`/`stop`/`restart` commands, by the
 * menu-bar applet (#1080).
 *
 * ONE service, one address. Every operation here is a `launchctl` call against
 * the single existing launchd agent; nothing in this file or in the applet
 * starts a server of its own, and the address lives only in `SERVICE_URL`.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SERVICE_HOME = join(homedir(), '.autonomy-studio', 'service');
export const SERVICE_REPO = join(SERVICE_HOME, 'repo');
export const LOG_DIR = join(SERVICE_HOME, 'logs');
export const LAUNCHD_LABEL = 'com.autonomy.studio-server';
/** The address the launchd plist binds. The ONLY place the port is stated here. */
export const SERVICE_URL = 'http://127.0.0.1:8788';

const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);

/**
 * The `launchctl` argv for an action on the one agent. `loaded` says whether
 * launchd currently has it: `kickstart` needs a loaded service, so starting an
 * unloaded one (after Stop) re-bootstraps the same installed plist.
 */
export function launchctlArgs(action, uid, loaded) {
  const domain = `gui/${String(uid)}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  switch (action) {
    case 'restart':
      return ['kickstart', '-k', target];
    case 'start':
      return loaded ? ['kickstart', target] : ['bootstrap', domain, PLIST];
    case 'stop':
      return ['bootout', target];
    default:
      throw new Error(`unknown action '${String(action)}' — use start, stop or restart`);
  }
}

/** Read `launchctl print` output: is the agent loaded, and does it have a pid. */
export function parseLaunchctlPrint(text) {
  if (text.trim() === '') return { loaded: false, pid: null };
  const m = /^\s*pid = (\d+)/m.exec(text);
  return { loaded: true, pid: m ? Number(m[1]) : null };
}

function defaultGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: SERVICE_REPO,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * What the applet shows. "running" is decided by the process ANSWERING at the
 * address, and the commit is what it says it is, not what is checked out. A
 * stopped service is a normal answer, not an error.
 */
export async function readInfo({ fetchImpl = fetch, git = defaultGit } = {}) {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  let commit = null;
  let state = 'stopped';
  try {
    const res = await fetchImpl(`${SERVICE_URL}/api/version`, {
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const body = await res.json();
      state = 'running';
      commit = typeof body.commit === 'string' ? body.commit : null;
    }
  } catch {
    // Not answering: stopped.
  }
  return { state, commit, branch, url: SERVICE_URL, logsDir: LOG_DIR };
}

/** Apply an action to the one agent. */
export function control(action) {
  const uid = process.getuid?.() ?? 501;
  const target = `gui/${String(uid)}/${LAUNCHD_LABEL}`;
  let printed = '';
  try {
    printed = execFileSync('launchctl', ['print', target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    // Not loaded.
  }
  const { loaded } = parseLaunchctlPrint(printed);
  /* Stop of an already-stopped service, or restart of an unloaded one, is made
     the thing the operator meant rather than an error. */
  if (action === 'stop' && !loaded) return;
  const effective = action === 'restart' && !loaded ? 'start' : action;
  execFileSync('launchctl', launchctlArgs(effective, uid, loaded), { stdio: 'inherit' });
}
