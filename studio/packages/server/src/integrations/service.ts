import {
  INTEGRATION_CONCERNS,
  versionStatus,
  type IntegrationChoices,
  type IntegrationConcern,
  type IntegrationsResponse,
} from '@autonomy-studio/shared';
import { BadRequestError } from '../errors.js';
import type { LatestSource } from './latest.js';
import { probeVersion, type ProbeExec } from './probe.js';
import { INTEGRATION_REGISTRY, concernDef } from './registry.js';

/**
 * A host's tools change rarely; probing on every page load would spawn a
 * handful of processes each time. Re-probe at most this often.
 */
export const PROBE_CACHE_MS = 5 * 60 * 1000;

export interface IntegrationsService {
  /** Every concern with its default, the workspace's override and each option's version status. */
  view(choices: IntegrationChoices, stored: boolean): Promise<IntegrationsResponse>;
  /** Refuses (400) choices that name an option the registry does not allow there. */
  validate(choices: IntegrationChoices): void;
}

const keyOf = (concern: IntegrationConcern, option: string) => `${concern}/${option}`;

/**
 * #1418 OR25 — the integration registry read for one workspace. Probes and the
 * latest source are host-wide (the host is the same for every workspace); the
 * choices are the workspace's own.
 */
export function createIntegrationsService(deps: {
  exec: ProbeExec;
  latest: LatestSource;
  now?: () => number;
}): IntegrationsService {
  const now = deps.now ?? Date.now;
  let probed: { at: number; versions: Promise<Map<string, string | null>> } | null = null;

  async function probeAll(): Promise<Map<string, string | null>> {
    const entries = await Promise.all(
      INTEGRATION_REGISTRY.flatMap((c) =>
        c.options
          .filter((o) => o.probe !== undefined)
          .map(async (o) => {
            const version = await probeVersion(o.probe!, { exec: deps.exec });
            return [keyOf(c.concern, o.id), version] as const;
          }),
      ),
    );
    return new Map(entries);
  }

  function installedVersions(): Promise<Map<string, string | null>> {
    if (probed === null || now() - probed.at >= PROBE_CACHE_MS) {
      // One shared promise, so two page loads at once probe once.
      probed = { at: now(), versions: probeAll() };
    }
    return probed.versions;
  }

  return {
    async view(choices, stored) {
      const [installed, latest] = await Promise.all([installedVersions(), deps.latest.read()]);
      return {
        stored,
        latestSource: { configured: deps.latest.configured, checkedAt: latest.checkedAt },
        concerns: INTEGRATION_REGISTRY.map((c) => {
          const ids = new Set(c.options.map((o) => o.id));
          const disabled = new Set(choices.disabled[c.concern] ?? []);
          const picked = choices.overrides[c.concern];
          // A stored id a later release dropped reads as no override.
          const override =
            c.defaultOption !== null && picked !== undefined && ids.has(picked) ? picked : null;
          return {
            concern: c.concern,
            label: c.label,
            defaultOption: c.defaultOption,
            override,
            effective: override ?? c.defaultOption,
            scopes: [...c.scopes],
            byo: c.byo,
            options: c.options.map((o) => {
              const key = keyOf(c.concern, o.id);
              const version = installed.get(key) ?? null;
              const newest = latest.versions.get(key) ?? null;
              return {
                id: o.id,
                label: o.label,
                enabled: !(o.canDisable && disabled.has(o.id)),
                canDisable: o.canDisable,
                installed: version,
                supportedRange: o.supportedRange ?? null,
                latest: newest?.version ?? null,
                status: versionStatus({
                  installed: version,
                  probed: o.probe !== undefined,
                  range: o.supportedRange ?? null,
                  latest: newest?.version ?? null,
                }),
                changelogUrl: newest?.changelogUrl ?? o.changelogUrl ?? null,
              };
            }),
          };
        }),
      };
    },

    validate(choices) {
      for (const concern of INTEGRATION_CONCERNS) {
        const def = concernDef(concern);
        const options = new Map(def.options.map((o) => [o.id, o]));
        const disabled = choices.disabled[concern] ?? [];
        for (const id of disabled) {
          const option = options.get(id);
          if (option === undefined) {
            throw new BadRequestError(`${def.label} has no option "${id}"`);
          }
          if (!option.canDisable) {
            throw new BadRequestError(`${def.label}: "${option.label}" cannot be turned off`);
          }
        }
        const picked = choices.overrides[concern];
        if (picked === undefined) continue;
        if (def.defaultOption === null) {
          throw new BadRequestError(`${def.label} has no default to override`);
        }
        if (!options.has(picked)) {
          throw new BadRequestError(`${def.label} has no option "${picked}"`);
        }
        if (disabled.includes(picked)) {
          throw new BadRequestError(`${def.label}: the default cannot be an option turned off`);
        }
      }
    },
  };
}
