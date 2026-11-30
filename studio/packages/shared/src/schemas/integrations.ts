import { z } from 'zod';

/**
 * #1418 OR25 — the integration registry's shared vocabulary.
 *
 * Every pluggable concern registers as a CONCERN with a shipped default and its
 * options (`server/src/integrations/registry.ts`). A workspace may pick another
 * option as its default (an override) and turn options off; each option reports
 * the version installed on this host, the range studio supports and, when a
 * latest-version source is configured, the newest release.
 *
 * One home, so a new concern (script runtimes, alert channels, …) plugs in here
 * instead of inventing its own config and version handling.
 */
export const INTEGRATION_CONCERNS = [
  'connection_kinds',
  'dataset_formats',
  'script_runtimes',
  'transform_engines',
  'alert_channels',
  'storage_backends',
  'llm_providers',
  'quota_providers',
  'host_tools',
] as const;
export const IntegrationConcernSchema = z.enum(INTEGRATION_CONCERNS);
export type IntegrationConcern = z.infer<typeof IntegrationConcernSchema>;

/** Where an override may be set. This slice stores the workspace scope only. */
export const INTEGRATION_SCOPES = ['workspace', 'connection', 'node'] as const;
export const IntegrationScopeSchema = z.enum(INTEGRATION_SCOPES);
export type IntegrationScope = z.infer<typeof IntegrationScopeSchema>;

/**
 * An option's version standing, worst first:
 * - `not_installed` — the probe ran and found nothing on this host;
 * - `unsupported` — installed, outside the declared supported range;
 * - `update_available` — supported, and the latest source names a newer one;
 * - `ok` — supported and current, or supported with no latest to compare;
 * - `unknown` — nothing to probe (a built-in with no version of its own).
 */
export const INTEGRATION_VERSION_STATUSES = [
  'not_installed',
  'unsupported',
  'update_available',
  'ok',
  'unknown',
] as const;
export const IntegrationVersionStatusSchema = z.enum(INTEGRATION_VERSION_STATUSES);
export type IntegrationVersionStatus = z.infer<typeof IntegrationVersionStatusSchema>;

export const INTEGRATION_VERSION_STATUS_LABELS: Record<IntegrationVersionStatus, string> = {
  not_installed: 'Not installed',
  unsupported: 'Unsupported',
  update_available: 'Update available',
  ok: 'OK',
  unknown: 'No version',
};

export const IntegrationOptionViewSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  enabled: z.boolean(),
  /** `false` for an option the product cannot run without (the only engine, say). */
  canDisable: z.boolean(),
  installed: z.string().nullable(),
  supportedRange: z.string().nullable(),
  latest: z.string().nullable(),
  status: IntegrationVersionStatusSchema,
  changelogUrl: z.string().nullable(),
});
export type IntegrationOptionView = z.infer<typeof IntegrationOptionViewSchema>;

export const IntegrationConcernViewSchema = z.object({
  concern: IntegrationConcernSchema,
  label: z.string().min(1),
  /** `null` for a concern that is a SET of options with no one default (host tools). */
  defaultOption: z.string().nullable(),
  override: z.string().nullable(),
  /** The override when set, else the default. */
  effective: z.string().nullable(),
  scopes: z.array(IntegrationScopeSchema),
  /** How to bring your own, in a sentence; `null` where there is no seam yet. */
  byo: z.string().nullable(),
  options: z.array(IntegrationOptionViewSchema),
});
export type IntegrationConcernView = z.infer<typeof IntegrationConcernViewSchema>;

export const IntegrationsResponseSchema = z.object({
  concerns: z.array(IntegrationConcernViewSchema),
  /** Whether a latest-version source is configured; off by default (airgapped). */
  latestSource: z.object({
    configured: z.boolean(),
    /** When the cached latest versions were fetched; `null` before any success. */
    checkedAt: z.number().int().nullable(),
  }),
  /** `false` while the workspace has never saved its choices. */
  stored: z.boolean(),
});
export type IntegrationsResponse = z.infer<typeof IntegrationsResponseSchema>;

/**
 * What a workspace stores: a picked default per concern, and the options it
 * turned off, per concern. The SHAPE; option ids are checked against the
 * registry by the route.
 */
const IntegrationOptionIdSchema = z.string().min(1).max(100);
export const IntegrationChoicesSchema = z.object({
  overrides: z.partialRecord(IntegrationConcernSchema, IntegrationOptionIdSchema),
  disabled: z.partialRecord(IntegrationConcernSchema, z.array(IntegrationOptionIdSchema).max(100)),
});
export type IntegrationChoices = z.infer<typeof IntegrationChoicesSchema>;

export const EMPTY_INTEGRATION_CHOICES: IntegrationChoices = { overrides: {}, disabled: {} };

/** `PUT /api/workspace/integrations` — the whole document, `.strict()`. */
export const IntegrationChoicesPutBodySchema = IntegrationChoicesSchema.strict();

/**
 * The first dotted number in a tool's banner (`Python 3.12.4`, `git version
 * 2.39.5`, `v22.11.0`), padded to three parts; `null` when there is none.
 */
export function parseVersion(text: string): [number, number, number] | null {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** Negative, zero or positive as `a` is older than, equal to or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a) ?? [0, 0, 0];
  const pb = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    const diff = pa[i]! - pb[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Whether `version` meets every comparator in a space-separated range
 * (`>=3.10 <4`). Comparators: `>=`, `>`, `<=`, `<`, `=`; a bare version is `=`.
 */
export function satisfiesRange(version: string, range: string): boolean {
  return range
    .trim()
    .split(/\s+/)
    .filter((part) => part !== '')
    .every((part) => {
      const match = /^(>=|<=|>|<|=)?(.+)$/.exec(part);
      if (match === null) return false;
      const diff = compareVersions(version, match[2]!);
      switch (match[1] ?? '=') {
        case '>=':
          return diff >= 0;
        case '>':
          return diff > 0;
        case '<=':
          return diff <= 0;
        case '<':
          return diff < 0;
        default:
          return diff === 0;
      }
    });
}

/** One option's standing from its probe, range and latest (see the statuses). */
export function versionStatus(input: {
  installed: string | null;
  /** Whether the option HAS a probe; a built-in with none reads `unknown`. */
  probed: boolean;
  range: string | null;
  latest: string | null;
}): IntegrationVersionStatus {
  const { installed, probed, range, latest } = input;
  if (installed === null) return probed ? 'not_installed' : 'unknown';
  if (range !== null && !satisfiesRange(installed, range)) return 'unsupported';
  if (latest !== null && compareVersions(latest, installed) > 0) return 'update_available';
  return 'ok';
}
