import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { parseVersion } from '@autonomy-studio/shared';
import type { IntegrationProbe } from './registry.js';

/** Runs a command and resolves its output (stdout and stderr); rejects when it cannot run. */
export type ProbeExec = (command: string, args: readonly string[]) => Promise<string>;

/** A version banner is a line or two; a tool that takes longer is reported as missing. */
const PROBE_TIMEOUT_MS = 5_000;

export const defaultProbeExec: ProbeExec = async (command, args) => {
  const result = await execa(command, args, { timeout: PROBE_TIMEOUT_MS, all: true });
  return result.all ?? '';
};

const require = createRequire(import.meta.url);

/**
 * The installed version of a package the server ships with. Read from its
 * `package.json`, found by walking up from its entry point, because a package
 * whose `exports` map omits `./package.json` refuses the direct resolve.
 */
function packageVersion(name: string): string | null {
  let dir: string;
  try {
    dir = dirname(require.resolve(name));
  } catch {
    return null;
  }
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === name) return pkg.version ?? null;
    } catch {
      // no package.json at this level; keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * #1418 OR25 — an option's installed version as `major.minor.patch`, or `null`
 * when it is not installed: a missing binary, a failing command, a timeout or a
 * banner with no version in it. Never throws: a probe is a report, and one
 * missing tool must not fail the page.
 */
export async function probeVersion(
  probe: IntegrationProbe,
  deps: { exec: ProbeExec },
): Promise<string | null> {
  let text: string | null;
  try {
    switch (probe.kind) {
      case 'command':
        text = await deps.exec(probe.command, probe.args);
        break;
      case 'builtin':
        text = probe.read();
        break;
      case 'package':
        text = packageVersion(probe.name);
        break;
    }
  } catch {
    return null;
  }
  if (text === null) return null;
  const parsed = parseVersion(text);
  return parsed === null ? null : parsed.join('.');
}
