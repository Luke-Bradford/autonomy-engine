import { z } from 'zod';

/**
 * #1483 — how a trigger or an Execute Pipeline call picks the pipeline version
 * it runs. The stored `pipelineVersionId` is the ANCHOR in every mode: it names
 * the pipeline, and under `pin` it is also the version.
 *
 *  - `pin`    — always the anchor version. Every binding authored before #1483
 *               reads as this, so nothing changes behaviour on upgrade.
 *  - `latest` — the newest SAVED version of the anchor's pipeline.
 *  - `live`   — the active PUBLISHED version when the workspace is connected to
 *               a repository; the newest saved version when it is not (there is
 *               nothing to publish, as bind-to-active already treats it).
 *
 * The binding resolves at FIRE time (a trigger) or SPAWN time (a call). The run
 * records the version it resolved to, so a run never changes after it starts
 * and a replay reads the same version.
 */
export const VersionBindingSchema = z.enum(['pin', 'latest', 'live']);
export type VersionBinding = z.infer<typeof VersionBindingSchema>;

/** What a form or a list CALLS each binding. Display only. */
export const VERSION_BINDING_LABELS: Record<VersionBinding, string> = {
  pin: 'Pin to this version',
  latest: 'Follow latest',
  live: 'Follow live',
};

/** What each binding DOES, one line each. */
export const VERSION_BINDING_DESCRIPTIONS: Record<VersionBinding, string> = {
  pin: 'Always runs the version picked here, even after newer versions are saved.',
  latest: 'Runs the newest saved version each time it fires.',
  live:
    'Runs the published version each time it fires. Without a connected repository, ' +
    'runs the newest saved version.',
};

/**
 * The binding a new trigger or call gets when its author picks none: `live`
 * when the workspace publishes (a repository is connected), `latest` when it
 * does not. As in ADF, where triggers run the published pipeline.
 */
export function defaultVersionBinding(workspacePublishes: boolean): VersionBinding {
  return workspacePublishes ? 'live' : 'latest';
}

/**
 * #1483 — what a pipeline's bindings resolve to NOW
 * (`GET /api/pipelines/:id/version-bindings`). `latest`/`live` are `null` when
 * there is nothing to resolve to (no saved version; nothing published in a
 * workspace that publishes).
 */
export const VersionRefSchema = z.object({
  pipelineVersionId: z.string().min(1),
  version: z.number().int().positive(),
});
export type VersionRef = z.infer<typeof VersionRefSchema>;

export const PipelineVersionBindingsSchema = z.object({
  pipelineId: z.string().min(1),
  workspacePublishes: z.boolean(),
  defaultBinding: VersionBindingSchema,
  latest: VersionRefSchema.nullable(),
  live: VersionRefSchema.nullable(),
});
export type PipelineVersionBindings = z.infer<typeof PipelineVersionBindingsSchema>;

/**
 * #1483 — what one trigger's binding resolves to NOW
 * (`GET /api/triggers/resolved-versions`). `resolved` is `null` for an unbound
 * trigger, and for a binding with nothing to resolve to; `reason` then says why.
 */
export const TriggerResolvedVersionSchema = z.object({
  triggerId: z.string().min(1),
  versionBinding: VersionBindingSchema,
  resolved: VersionRefSchema.nullable(),
  reason: z.string().optional(),
});
export type TriggerResolvedVersion = z.infer<typeof TriggerResolvedVersionSchema>;
export const TriggerResolvedVersionListSchema = z.array(TriggerResolvedVersionSchema);
