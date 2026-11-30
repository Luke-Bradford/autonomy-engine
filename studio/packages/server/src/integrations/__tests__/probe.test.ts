import { describe, expect, it } from 'vitest';
import { INTEGRATION_CONCERNS, parseVersion } from '@autonomy-studio/shared';
import { INTEGRATION_REGISTRY } from '../registry.js';
import { probeVersion, type ProbeExec } from '../probe.js';

/**
 * #1418 OR25 — a probe test per integration. Every registered option with a
 * probe has a case here; the guard below fails when one is added without.
 *
 * A `command` probe runs against a stubbed exec that answers with the tool's
 * real banner, so the test proves the banner is read, not that this machine
 * has the tool. A `builtin` or `package` probe is read for real: it reads the
 * server's own process and dependencies, which every machine running the
 * suite has.
 */
const COMMAND_BANNERS: Record<string, { banner: string; version: string }> = {
  'llm_providers/ollama': { banner: 'ollama version is 0.5.7', version: '0.5.7' },
  'llm_providers/claude_cli': { banner: '2.0.14 (Claude Code)', version: '2.0.14' },
  'llm_providers/codex_cli': { banner: 'codex-cli 0.46.0', version: '0.46.0' },
  'host_tools/git': { banner: 'git version 2.39.5 (Apple Git-154)', version: '2.39.5' },
  'host_tools/python': { banner: 'Python 3.12.4', version: '3.12.4' },
  'host_tools/uv': { banner: 'uv 0.4.30 (Homebrew 2024-11-05)', version: '0.4.30' },
};

/** Read in-process: the expected value is what the process itself reports. */
const BUILTIN_OR_PACKAGE = new Set([
  'connection_kinds/sqlite',
  'connection_kinds/postgres',
  'dataset_formats/parquet',
  'script_runtimes/sqlite',
  'script_runtimes/postgres',
  'transform_engines/sqlite',
  'host_tools/node',
]);

const probed = INTEGRATION_REGISTRY.flatMap((c) =>
  c.options
    .filter((o) => o.probe !== undefined)
    .map((o) => ({ key: `${c.concern}/${o.id}`, probe: o.probe! })),
);

const stubExec =
  (stdout: string): ProbeExec =>
  async () =>
    stdout;

const missingExec: ProbeExec = async () => {
  throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
};

describe('#1418 the integration registry', () => {
  it('registers every concern exactly once, each default among its options', () => {
    expect(INTEGRATION_REGISTRY.map((c) => c.concern)).toEqual([...INTEGRATION_CONCERNS]);
    for (const c of INTEGRATION_REGISTRY) {
      const ids = c.options.map((o) => o.id);
      expect(new Set(ids).size, c.concern).toBe(ids.length);
      if (c.defaultOption !== null) expect(ids, c.concern).toContain(c.defaultOption);
    }
  });

  it('has a probe case for every probed option', () => {
    const covered = new Set([...Object.keys(COMMAND_BANNERS), ...BUILTIN_OR_PACKAGE]);
    expect(probed.map((p) => p.key).filter((k) => !covered.has(k))).toEqual([]);
  });
});

describe('#1418 probes', () => {
  for (const { key, probe } of probed) {
    if (probe.kind === 'command') {
      it(`${key} reads ${probe.command} --version`, async () => {
        const fixture = COMMAND_BANNERS[key]!;
        let ran: [string, readonly string[]] | null = null;
        const exec: ProbeExec = async (command, args) => {
          ran = [command, args];
          return fixture.banner;
        };
        await expect(probeVersion(probe, { exec })).resolves.toBe(fixture.version);
        expect(ran).toEqual([probe.command, ['--version']]);
      });
      it(`${key} reads not installed when the binary is missing`, async () => {
        await expect(probeVersion(probe, { exec: missingExec })).resolves.toBeNull();
      });
    } else {
      it(`${key} reads a version in-process`, async () => {
        const version = await probeVersion(probe, { exec: stubExec('') });
        expect(version).not.toBeNull();
        expect(parseVersion(version!)).not.toBeNull();
      });
    }
  }

  it('reads node as this process reports it', async () => {
    const node = probed.find((p) => p.key === 'host_tools/node')!;
    await expect(probeVersion(node.probe, { exec: missingExec })).resolves.toBe(
      process.versions.node,
    );
  });

  it('reads null for a banner with no version in it', async () => {
    const git = probed.find((p) => p.key === 'host_tools/git')!;
    await expect(probeVersion(git.probe, { exec: stubExec('oops') })).resolves.toBeNull();
  });
});
