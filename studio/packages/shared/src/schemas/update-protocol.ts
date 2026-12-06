import { z } from 'zod';
import { BuildInfoSchema } from './build-info.js';

/**
 * The update protocol (docs/2026-07-30-packaging-and-updates.md, decision 2).
 *
 * Shared because three parties must agree on the same bytes: the server that
 * writes the request marker, the updater agent (a separate process, plain Node)
 * that reads it and writes the result, and the web client that renders progress.
 */

/**
 * What CI publishes for one artifact: the build identity plus what an updater
 * needs to fetch and trust it. `notes` is part of the manifest from the first
 * release so the banner can render patch notes with no second lookup
 * (decision 3) — retrofitting it would leave every earlier release without.
 *
 * `url` must be https: the updater downloads from it, and a manifest naming a
 * `file:` path would turn a poisoned manifest into a local file read.
 */
export const ReleaseManifestSchema = BuildInfoSchema.extend({
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
  url: z.string().url().startsWith('https://'),
  notes: z.string(),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const UPDATE_ACTIONS = ['apply', 'rollback'] as const;
export const UpdateActionSchema = z.enum(UPDATE_ACTIONS);
export type UpdateAction = z.infer<typeof UpdateActionSchema>;

/**
 * `state/update-request.json`: the marker the updater agent's `WatchPaths` fires
 * on. An apply names its target release in full (the agent must not have to
 * trust a second lookup); a rollback targets whatever `app-previous/` holds.
 */
export const UpdateRequestSchema = z
  .object({
    id: z.string().min(1),
    action: UpdateActionSchema,
    requestedBy: z.string().min(1),
    requestedAt: z.string().datetime(),
    from: z.string().min(1),
    to: ReleaseManifestSchema.nullable(),
  })
  .refine((r) => (r.action === 'apply') === (r.to !== null), {
    message: 'an apply request names its target release; a rollback has none',
    path: ['to'],
  });
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

export const UPDATE_OUTCOMES = ['succeeded', 'failed'] as const;
export const UpdateOutcomeSchema = z.enum(UPDATE_OUTCOMES);
export type UpdateOutcome = z.infer<typeof UpdateOutcomeSchema>;

/**
 * `update-result.json`: written by the agent when an attempt ends. `message` is
 * what the UI shows on failure and, deliberately, names the rollback — it is
 * discoverable at the moment it is needed rather than in documentation nobody
 * has open (decision 4). `rolledBack` says whether the agent already restored
 * the previous build itself.
 */
export const UpdateResultSchema = z.object({
  id: z.string().min(1),
  action: UpdateActionSchema,
  outcome: UpdateOutcomeSchema,
  from: z.string().min(1),
  to: z.string().min(1).nullable(),
  finishedAt: z.string().datetime(),
  message: z.string().nullable(),
  rolledBack: z.boolean(),
});
export type UpdateResult = z.infer<typeof UpdateResultSchema>;

export const UPDATE_PHASES = ['idle', 'pending', 'succeeded', 'failed'] as const;
export const UpdatePhaseSchema = z.enum(UPDATE_PHASES);
export type UpdatePhase = z.infer<typeof UpdatePhaseSchema>;

/** `GET /api/update/status`: what the UI polls while an update runs. */
export const UpdateProgressSchema = z.object({
  /** An updater agent watches this install; `false` for a dev checkout or container. */
  managed: z.boolean(),
  phase: UpdatePhaseSchema,
  request: UpdateRequestSchema.nullable(),
  result: UpdateResultSchema.nullable(),
  /** `app-previous/` exists, so `POST /api/update/rollback` can be honoured. */
  rollbackAvailable: z.boolean(),
});
export type UpdateProgress = z.infer<typeof UpdateProgressSchema>;

export const ApplyUpdateBodySchema = z.object({ version: z.string().min(1) });
export type ApplyUpdateBody = z.infer<typeof ApplyUpdateBodySchema>;
