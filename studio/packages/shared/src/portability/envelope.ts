import { z } from 'zod';
import { CATALOG_VERSION, SCHEMA_VERSION } from '../schemas/version.js';
import { ConnectionPublicSchema } from '../schemas/connection.js';
import { DatasetSchema } from '../schemas/dataset.js';
import { GlobalParamSchema } from '../schemas/global-param.js';
import {
  NodeSchema,
  PipelineSchema,
  PipelineVersionSchema,
  VariableDefSchema,
} from '../schemas/pipeline.js';
import { StorageEventConfigSchema, TriggerPublicSchema } from '../schemas/trigger.js';
import { VersionBindingSchema } from '../schemas/version-binding.js';
import { formatZodIssues } from '../schemas/zod-issues.js';
import { RESOURCE_KINDS } from './paths.js';
import { isPlainObject } from '../engine/functions.js';

/**
 * A pipeline node as it appears in an EXPORT: `connectionId` is always
 * present but nulled (a connection id from another workspace is meaningless
 * — the importer re-binds to their OWN connections). Distinct from
 * `NodeSchema` (whose `connectionId` is `optional()`, never `null`, on the
 * live DB row) because the export/import DTOs are their own contract, not
 * the same shape as the stored entity.
 */
export const NodeExportSchema = NodeSchema.omit({
  connectionId: true,
  connectionIds: true,
  datasetIds: true,
}).extend({
  connectionId: z.string().min(1).nullable(),
  /**
   * M1 (#1104) — the PAIRED binding in export form. Each END is independently
   * nullable, because each is independently literal-or-`${}`: a copy may route
   * its source dynamically and pin its sink literally, and nulling the pair as a
   * unit would destroy the portable half.
   *
   * OPTIONAL, unlike the singular (which every export emits as present-and-
   * nulled). A node with no pair must NOT gain an empty pair in its export: the
   * git content form serializes node fields verbatim
   * (`portability/content-form.ts`), so emitting the key unconditionally would
   * change the committed bytes of every pipeline in every workspace and report
   * them all as drifted. Absent means "this node binds no pair", which is the
   * honest reading.
   */
  connectionIds: z
    .object({
      source: z.string().min(1).nullable(),
      sink: z.string().min(1).nullable(),
      /**
       * #1600 OR41 C6c-1a — the session log's connection, on the dataset sink's
       * rule (M12, below): ABSENT means the node binds none, and is omitted
       * rather than exported as `null`, which would change the committed bytes
       * of every Copy; `null` means export stripped a literal. A stripped log
       * end drops ALONE on import (the pair is whole without it); a stripped
       * source or sink drops the pair, log included.
       */
      log: z.string().min(1).nullable().optional(),
    })
    .optional(),
  /**
   * M3 (#1117) — the paired dataset ADDRESS in export form, shaped exactly like
   * `connectionIds` above and for the identical reasons: each END independently
   * nullable (each is independently literal-or-`${}`, and nulling the pair as a
   * unit would destroy the portable half), and the whole key OPTIONAL so a node
   * that binds no datasets gains no key.
   *
   * That optionality is load-bearing rather than tidy. The git content form
   * serializes node fields verbatim (`portability/content-form.ts` excludes
   * `position` alone), so emitting the key unconditionally would change the
   * committed bytes of every pipeline in every workspace and report them all as
   * drifted.
   *
   * It also removes the need for an envelope-level stripped-refs list. The
   * singular `connectionId` needs `strippedConnectionRefs` because it is ALWAYS
   * present-and-nulled, so "was it bound?" is genuinely underivable from the
   * node. Here a null end can only mean "export stripped a literal", which is
   * the flag itself — `import.ts` derives the `unresolvedDatasetRef` attention
   * item from it directly rather than carrying a second SSOT for the same fact.
   *
   * M12 slice 1 (#1220) — `sink` is additionally OPTIONAL, and the two states are
   * NOT interchangeable. This is the whole reason the widening is `.optional()`
   * on top of `.nullable()` rather than a reuse of the existing null:
   *
   *   - `sink: null`  — the node BOUND a sink and export stripped the literal.
   *                     Unresolvable, so the pair drops WHOLE on import.
   *   - `sink` ABSENT — the node never bound one (a source-only reader).
   *                     Portable as it stands, so `{source}` survives import.
   *
   * Collapsing them either way is a silent loss: reading absent as null drops a
   * source-only node's binding on a round-trip (the #473 shape), and reading
   * null as absent would resurrect a stripped copy as a source-only one, which
   * would then run and copy nothing. The paragraph above still holds for the
   * flag — a NULL end is what `import.ts` reports; an absent one is not an
   * attention item, because nothing was lost.
   *
   * No `SCHEMA_VERSION` bump and no upgrader (`envelope.ts` carries three). An
   * older export always carries both ends, so it parses here unchanged; this
   * widening only admits a shape older exports could not contain.
   *
   * #1600 OR41 C1q — `source` takes the same null-vs-absent split. NULL = export
   * stripped a literal source (drops whole, as before); ABSENT = the node reads
   * an inline source (`inlineDatasets`, which carries no id and travels in the
   * node as is), so `{sink}` survives import beside it.
   */
  datasetIds: z
    .object({
      source: z.string().min(1).nullable().optional(),
      sink: z.string().min(1).nullable().optional(),
    })
    .optional(),
});
export type NodeExport = z.infer<typeof NodeExportSchema>;

/**
 * #3 G1 — `resourceId` as it appears in an EXPORT: required-nullable, unlike
 * the stored schemas where it is required non-null. `null` means "exported
 * before G1 existed" (the v3→v4 upgrader backfills it — an upgrader must be
 * DETERMINISTIC, so it cannot mint a random id; `null` is the honest
 * "never had one"). PORTABLE import ignores this field entirely (it mints new
 * ids by design — that IS portable semantics); only the workspace-git import
 * (#3 G4/G5) will read it, treating `null` as legacy-no-identity → create-new.
 */
const exportResourceId = z.string().min(1).nullable();

/** A `PipelineVersion` as it appears in an export: identical to the stored
 * row except every node's `connectionId` is nulled (see `NodeExportSchema`)
 * and `resourceId` is nullable (see `exportResourceId`). */
export const PipelineVersionExportSchema = PipelineVersionSchema.omit({
  nodes: true,
  resourceId: true,
  // #3 G6b — git provenance is LOCAL derived state (which commit/blob/branch/path
  // a version was imported FROM on THIS machine), never authoring content.
  // Serializing it would (1) leak one machine's checkout details cross-machine and
  // (2) make a file's committed bytes depend on its own git blob sha — a
  // self-referential churn loop. `z.object` strips it on export and ignores it on
  // any future import — no SCHEMA_VERSION bump (same posture as `archived`).
  sourceCommit: true,
  sourceBranch: true,
  sourceFilePath: true,
  sourceBlobSha: true,
  // F10 audit metadata is local to an interactive save: an export/import has
  // no authenticated principal, so it must mint a null audit record instead
  // of carrying attribution or notes across workspaces.
  authorId: true,
  changeNote: true,
}).extend({
  nodes: z.array(NodeExportSchema),
  resourceId: exportResourceId,
  // #844 V1 (spec V-D2) — OPTIONAL in the export, with no default: an empty list
  // is omitted from the file (`omitEmptyLateFields`) so every pre-V1 file keeps
  // its bytes, and a version exported that way must parse back WITHOUT the key
  // being re-manufactured. Absent means "no variables", and the write schema
  // (`NewPipelineVersionSchema`) turns it back into `[]` on import.
  variables: z.array(VariableDefSchema).optional(),
  // #1 F8a — the same, for the same reason: an empty value is omitted from the
  // file, and must not be put back by the read schema's default on the way in
  // (`serializePipeline` parses this schema AFTER the omission).
  description: z.string().optional(),
  annotations: z.array(z.string()).optional(),
});
export type PipelineVersionExport = z.infer<typeof PipelineVersionExportSchema>;

/** The pipeline row as it appears in an export: `resourceId` nullable (see
 * `exportResourceId`). */
export const PipelineExportSchema = PipelineSchema.omit({
  resourceId: true,
  // #3 G5a — `archived` is a LOCAL runtime state, never authoring content: git
  // represents an archived pipeline as file ABSENCE (the G5b reconcile
  // delete-classification), so it never enters the wire. `z.object` strips it
  // on export and ignores it on any future import — no SCHEMA_VERSION bump.
  archived: true,
}).extend({
  resourceId: exportResourceId,
  // #1380 — ABSENT means top level. A pipeline with no folder is written
  // without the key (`omitEmptyRowFields`), so every file from before #1380
  // keeps its bytes; `.nullable()` as well so a hand-written `"folder": null`
  // means the same thing rather than failing the parse. Lenient here, like
  // `concurrency`: the import's write schema is where a bad folder is refused.
  folder: z.string().nullable().optional(),
});
export type PipelineExport = z.infer<typeof PipelineExportSchema>;

/**
 * `data` for a `kind: 'pipeline'` envelope: the pipeline row plus EVERY one
 * of its immutable `PipelineVersion`s (see `exportPipeline` in
 * `@autonomy-studio/server`'s `portability/export.ts`). Runs/triggers bound
 * to this pipeline are NOT included — out of scope for P1c (per-entity
 * export, no dependency-bundling).
 *
 * `strippedConnectionRefs` is the set of node ids (across all `versions`)
 * whose ORIGINAL `connectionId` was non-null before export nulled it (see
 * `stripNodeConnectionId` in `export.ts`) — i.e. nodes that actually need a
 * connection rebind on import. Nodes that never had a `connectionId` are NOT
 * in this list. `exportPipeline` always populates it; `.default([])` only
 * exists so an OLDER envelope (predating this field) still parses rather
 * than refusing outright — those envelopes simply report zero
 * `unresolvedConnectionRef` attention items on import.
 */
export const PipelineExportDataSchema = z.object({
  pipeline: PipelineExportSchema,
  versions: z.array(PipelineVersionExportSchema),
  strippedConnectionRefs: z.array(z.string().min(1)).default([]),
});
export type PipelineExportData = z.infer<typeof PipelineExportDataSchema>;

/**
 * `data` for a `kind: 'connection'` envelope: the connection minus
 * `secretRef` (never exported — see `ConnectionPublicSchema`), plus
 * `requiresSecret` so the importing UI knows a secret must be re-entered
 * before this connection can call its provider.
 *
 * #3 G8a — `secretStatus` and `enabled` are LOCAL-readiness state, never
 * authoring content: they are OMITTED here (like `resourceId` is re-shaped)
 * so they cannot land in a committed git artifact. `requiresSecret` remains the
 * export's single, machine-independent readiness signal. Leaving them in would
 * re-introduce the cross-workspace content-form churn class #674 (G8b) exists to
 * kill (`connectionContentForm` already strips `requiresSecret` for the same
 * reason) — a machine that has not re-entered a secret would differ on
 * `secretStatus`/`enabled` and re-classify `update` forever.
 */
export const ConnectionExportDataSchema = ConnectionPublicSchema.omit({
  resourceId: true,
  secretStatus: true,
  enabled: true,
}).extend({
  requiresSecret: z.boolean(),
  resourceId: exportResourceId,
  /**
   * #1477 — OPTIONAL here, with no default, unlike the read schema. An empty
   * description or annotation list is written WITHOUT the key
   * (`omitEmptyLateFields`), so every connection file committed before #1477
   * keeps its exact bytes; a default would put the key straight back at the
   * envelope parse. Absent means none: the import and the git apply both fill
   * `''` / `[]`.
   */
  description: z.string().optional(),
  annotations: z.array(z.string()).optional(),
});
export type ConnectionExportData = z.infer<typeof ConnectionExportDataSchema>;

/**
 * `data` for a `kind: 'dataset'` envelope (#1114, M2).
 *
 * Nothing is stripped and nothing is added beyond the `resourceId` reshape every
 * kind gets, because a dataset has no local-readiness state and no secret: its
 * store credential lives on the connection it names (spec §2.6), and its
 * `config` is declared non-secret. So — unlike a connection, which has to shed
 * `secretRef`/`secretStatus`/`enabled` — the whole row is authoring content.
 *
 * `connectionId` IS present here and is NOT a local db id: `serializeDataset`
 * remaps it to the connection's stable `resourceId` on the way out, and the
 * apply resolves it back. That is the difference between a portable address and
 * one workspace's private key committed into a shared repo (spec §3, one layer
 * up from the node refs it was written about).
 */
export const DatasetExportDataSchema = DatasetSchema.omit({
  resourceId: true,
}).extend({
  resourceId: exportResourceId,
});
export type DatasetExportData = z.infer<typeof DatasetExportDataSchema>;

/**
 * `data` for a `kind: 'global-param'` envelope (#844 GL6, spec GL-D6): exactly
 * `{ name, type, value, description }` — no DB id, no owner, no timestamps, and
 * no `resourceId` either. A global's identity IS its name (case-folded, see
 * `globalParamResourceId`), so the workspace parser derives it rather than
 * trusting a second field that could disagree with the name.
 *
 * SHAPE only, like the row schema. The write rules (the name rule, value vs
 * type, the byte bound) are applied where a global is WRITTEN — the git apply
 * and the single-file import, through the same boundary schemas `POST
 * /api/global-params` uses. A file with no `value` key is still refused here:
 * zod 4 treats a `z.unknown()` key as required, so an absent value is never read
 * as a present `undefined` one.
 */
export const GlobalParamExportDataSchema = GlobalParamSchema.pick({
  name: true,
  type: true,
  value: true,
  description: true,
});
export type GlobalParamExportData = z.infer<typeof GlobalParamExportDataSchema>;

/**
 * The ALREADY-public webhook config shape an export's `data.webhook` field
 * carries — i.e. `WebhookPublicConfigSchema`'s output type, but as a plain
 * (non-transforming) schema. This is deliberately NOT `WebhookPublicConfigSchema`
 * itself: that schema is `WebhookConfigSchema.transform(...)`, so Zod
 * validates its INPUT against `WebhookConfigSchema` first (which REQUIRES
 * `secretRef`) before stripping it — fine the first time (stripping a live
 * `Trigger.webhook`), but it can never be re-applied to its own
 * already-stripped output, which is exactly what re-parsing an export
 * envelope (whose `secretRef` is already gone) needs to do.
 */
export const WebhookExportConfigSchema = z.record(z.string(), z.unknown());
export type WebhookExportConfig = z.infer<typeof WebhookExportConfigSchema>;

/**
 * `data` for a `kind: 'trigger'` envelope: the trigger with
 * `pipelineVersionId` nulled (a cross-workspace pipeline-version id is
 * meaningless — the importer re-binds on the receiving side) and
 * `webhook.secretRef` stripped (`webhook` here is the already-public shape,
 * see `WebhookExportConfigSchema`).
 */
export const TriggerExportDataSchema = TriggerPublicSchema.omit({
  pipelineVersionId: true,
  webhook: true,
  resourceId: true,
}).extend({
  pipelineVersionId: z.string().min(1).nullable(),
  webhook: WebhookExportConfigSchema.nullable(),
  resourceId: exportResourceId,
  // #1483 — OMITTED for `pin` (`serializeTrigger`), so every trigger file
  // committed before the field existed stays byte-identical; absent reads as
  // `pin` wherever the export is applied.
  versionBinding: VersionBindingSchema.optional(),
  // #1408 OR17 — OMITTED when null (`serializeTrigger`), for the same
  // byte-identical reason; absent reads as "no storage watch". In the
  // workspace form `connectionId` is the connection's resourceId.
  storageEvent: StorageEventConfigSchema.nullable().optional(),
});
export type TriggerExportData = z.infer<typeof TriggerExportDataSchema>;

/**
 * #1483 — a trigger's export data with a `pin` binding left out, the form every
 * trigger file had before bindings existed. The one place `pin` is dropped, so
 * the standalone export and the workspace serializer cannot disagree.
 *
 * #1408 OR17 — and, for the same reason, with no `storageEvent` key when the
 * trigger has no storage watch.
 */
export function omitPinBinding(data: TriggerExportData): TriggerExportData {
  const { versionBinding, storageEvent, ...rest } = data;
  return {
    ...rest,
    ...(versionBinding === 'pin' || versionBinding === undefined ? {} : { versionBinding }),
    ...(storageEvent === null || storageEvent === undefined ? {} : { storageEvent }),
  };
}

/**
 * The portable resource kinds, derived from `RESOURCE_KINDS` (`paths.ts`) so the
 * export vocabulary and the git-directory vocabulary can never be two lists of
 * one fact. #1112 — this WAS a hand-written `z.enum(['pipeline','connection',
 * 'trigger'])` sitting a few files away from the SSOT with the same three
 * strings in it; the M2 exhaustiveness pin removes the duplicate rather than
 * adding a fourth place to remember.
 *
 * `ExportEnvelopeSchema` below stays a spelled-out discriminated union on
 * purpose: a new resource kind must not become importable merely by joining
 * `RESOURCE_KINDS` — it needs a `data` schema written for it first.
 */
export const ExportKindSchema = z.enum(RESOURCE_KINDS);
export type ExportKind = z.infer<typeof ExportKindSchema>;

const EnvelopeBaseShape = {
  schemaVersion: z.number().int(),
  catalogVersion: z.number().int(),
  exportedAt: z.number().int(),
};

/**
 * The one export/import wire format for every config object (per the target
 * architecture: "Every config object exports as version-stamped JSON").
 * Discriminated on `kind` so `data` is exactly the right shape for what was
 * exported. `schemaVersion`/`catalogVersion` gate what
 * `parseAndUpgradeEnvelope` (below) will accept on import.
 */
export const ExportEnvelopeSchema = z.discriminatedUnion('kind', [
  z.object({ ...EnvelopeBaseShape, kind: z.literal('pipeline'), data: PipelineExportDataSchema }),
  z.object({
    ...EnvelopeBaseShape,
    kind: z.literal('connection'),
    data: ConnectionExportDataSchema,
  }),
  z.object({ ...EnvelopeBaseShape, kind: z.literal('trigger'), data: TriggerExportDataSchema }),
  z.object({ ...EnvelopeBaseShape, kind: z.literal('dataset'), data: DatasetExportDataSchema }),
  z.object({
    ...EnvelopeBaseShape,
    kind: z.literal('global-param'),
    data: GlobalParamExportDataSchema,
  }),
]);
export type ExportEnvelope = z.infer<typeof ExportEnvelopeSchema>;

/**
 * Thrown by `parseAndUpgradeEnvelope` for anything it refuses to import: a
 * `schemaVersion`/`catalogVersion` newer than this build supports, a missing
 * upgrader for an older `schemaVersion`, malformed JSON/shape, or a final Zod
 * validation failure. Callers (`POST /api/import`) map this to a structured
 * 400 — never a raw stack trace or a leaked internal error shape.
 */
export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

/**
 * A single schema-version migration step: takes the raw (already
 * JSON-parsed, NOT yet Zod-validated) envelope object at `fromSchemaVersion`
 * and returns the envelope object at `fromSchemaVersion + 1` (with its own
 * `schemaVersion` field bumped to match). Deliberately `unknown` in/out — an
 * upgrader's whole job is reshaping a payload that does NOT yet conform to
 * the current Zod schemas.
 */
export type Upgrader = (env: unknown) => unknown;

export type UpgraderRegistry = ReadonlyMap<number, Upgrader>;

/**
 * v1→v2 (#5 S8): backfill the two required-nullable trigger fields added since
 * schemaVersion 1 — `recurrence` (#5 S5b; its missing bump left every pre-S5b
 * trigger export un-importable, healed here) and `event` (#5 S8) — as `null`
 * (the honest "never had one" value; contrast #473's manufactured `.default`).
 * Only a `kind:'trigger'` envelope's `data` is touched; an already-present key
 * (a post-S5b v1 export DOES carry `recurrence`) is never clobbered. Pipeline/
 * connection envelopes pass through with only the version stamp advanced.
 */
function upgradeV1ToV2(env: unknown): unknown {
  if (!isPlainObject(env)) return env; // parseAndUpgradeEnvelope rejects it next
  const upgraded: Record<string, unknown> = { ...env, schemaVersion: 2 };
  if (env.kind === 'trigger' && isPlainObject(env.data)) {
    upgraded.data = { recurrence: null, event: null, ...env.data };
  }
  return upgraded;
}

/**
 * The live upgrader registry, keyed by the `schemaVersion` an upgrader
 * migrates FROM. A future schema bump adds exactly ONE entry here;
 * `parseAndUpgradeEnvelope`'s chaining loop already handles a multi-step chain
 * (v1→v2→v3, ...) with no further change required. Tests inject their OWN
 * registry (see `parseAndUpgradeEnvelope`'s `upgraders` param) rather than
 * mutating this shared instance, so a fake upgrader registered in a test never
 * leaks into another test file or into production parsing.
 */
/**
 * v2→v3 (#5 S9): backfill the required-nullable trigger field added since
 * schemaVersion 2 — `window` (the tumbling-window geometry) — as `null` (the
 * honest "never had one" value). Only a `kind:'trigger'` envelope's `data` is
 * touched; an already-present key is never clobbered. Pipeline/connection
 * envelopes pass through with only the version stamp advanced.
 */
function upgradeV2ToV3(env: unknown): unknown {
  if (!isPlainObject(env)) return env; // parseAndUpgradeEnvelope rejects it next
  const upgraded: Record<string, unknown> = { ...env, schemaVersion: 3 };
  if (env.kind === 'trigger' && isPlainObject(env.data)) {
    upgraded.data = { window: null, ...env.data };
  }
  return upgraded;
}

/**
 * v3→v4 (#3 G1): backfill the required-nullable `resourceId` added to EVERY
 * exported resource — unlike v1→v2/v2→v3 (trigger-only), this touches ALL
 * THREE kinds, including the NESTED `data.pipeline` and every entry of
 * `data.versions[]` for a pipeline envelope. `null` is the honest "exported
 * before stable identity existed" value (an upgrader must be deterministic,
 * so it can never MINT an id — see `exportResourceId`); an already-present
 * key is never clobbered.
 */
const V3_TO_V4_BACKFILLS: Record<
  ExportKind,
  (data: Record<string, unknown>) => Record<string, unknown>
> = {
  // A pipeline envelope carries identity in two NESTED places as well as the
  // top level, so it is the one kind whose backfill is not a one-liner.
  pipeline: (data) => {
    const next: Record<string, unknown> = { ...data };
    if (isPlainObject(next.pipeline)) {
      next.pipeline = { resourceId: null, ...next.pipeline };
    }
    if (Array.isArray(next.versions)) {
      next.versions = next.versions.map((version) =>
        isPlainObject(version) ? { resourceId: null, ...version } : version,
      );
    }
    return next;
  },
  connection: (data) => ({ resourceId: null, ...data }),
  // #1114 — IDENTITY, deliberately, and not merely "nothing to do". `dataset`
  // postdates schemaVersion 4, so no v3 dataset envelope can exist to upgrade.
  // Backfilling `resourceId: null` the way the older kinds do would manufacture
  // an "exported before stable identity existed" fact for a kind that never
  // lacked one — the same class of lie as a defaulted `columns`.
  dataset: (data) => data,
  // #844 GL6 — identity for the same reason: `global-param` postdates v4, and
  // its file carries no `resourceId` at all (the name is the identity).
  'global-param': (data) => data,
  trigger: (data) => ({ resourceId: null, ...data }),
};

function upgradeV3ToV4(env: unknown): unknown {
  if (!isPlainObject(env)) return env; // parseAndUpgradeEnvelope rejects it next
  const upgraded: Record<string, unknown> = { ...env, schemaVersion: 4 };
  if (!isPlainObject(env.data)) return upgraded; // final validation rejects it
  // The ONE site in the #1112 pin indexed by UNTRUSTED input: at this point in
  // the chain `env` is raw parsed JSON that no schema has seen (validation is
  // the LAST step of `parseAndUpgradeEnvelope`), so `kind` may be an unknown
  // string, a number, or absent. Validate before indexing — a bare
  // `V3_TO_V4_BACKFILLS[env.kind as ExportKind]` would return `undefined` and
  // then throw a raw TypeError, turning the import route's clean 400 into a
  // 500. Falling through leaves `data` untouched, exactly as the old
  // if/else-if chain did, and the final `ExportEnvelopeSchema.safeParse`
  // refuses it as an `ImportError`.
  const kind = ExportKindSchema.safeParse(env.kind);
  if (!kind.success) return upgraded;
  upgraded.data = V3_TO_V4_BACKFILLS[kind.data](env.data);
  return upgraded;
}

export const UPGRADERS: Map<number, Upgrader> = new Map([
  [1, upgradeV1ToV2],
  [2, upgradeV2ToV3],
  [3, upgradeV3ToV4],
]);

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ImportError('Malformed import: invalid JSON');
  }
}

/**
 * The one import entry point every envelope must pass through: JSON-parses
 * `raw` if it's a string, chains any registered `Upgrader`s from the
 * envelope's own `schemaVersion` up to the current `SCHEMA_VERSION`, then
 * validates the result against `ExportEnvelopeSchema`. Refuses (via
 * `ImportError`) a `schemaVersion`/`catalogVersion` newer than this build
 * supports, a chain missing an upgrader, an upgrader that doesn't advance
 * `schemaVersion`, or a final shape that still doesn't validate.
 */
export function parseAndUpgradeEnvelope(
  raw: unknown,
  upgraders: UpgraderRegistry = UPGRADERS,
): ExportEnvelope {
  const parsed = typeof raw === 'string' ? parseJson(raw) : raw;
  if (!isPlainObject(parsed)) {
    throw new ImportError('Malformed import: expected a JSON object');
  }

  let current: Record<string, unknown> = parsed;

  const catalogVersion = current.catalogVersion;
  if (typeof catalogVersion !== 'number' || !Number.isInteger(catalogVersion)) {
    throw new ImportError('Malformed import: missing or invalid catalogVersion');
  }
  if (catalogVersion > CATALOG_VERSION) {
    throw new ImportError(
      `Cannot import: catalogVersion ${catalogVersion} is newer than this build supports (${CATALOG_VERSION})`,
    );
  }

  const rawSchemaVersion = current.schemaVersion;
  if (typeof rawSchemaVersion !== 'number' || !Number.isInteger(rawSchemaVersion)) {
    throw new ImportError('Malformed import: missing or invalid schemaVersion');
  }
  // Explicitly typed `number` (not inferred from the `unknown` property
  // access above): a `let` reassigned inside the loop below loses its
  // narrowed-from-`unknown` type across loop iterations under TS's control
  // flow analysis, which would otherwise make every use below type as
  // `unknown` again.
  let schemaVersion: number = rawSchemaVersion;
  if (schemaVersion > SCHEMA_VERSION) {
    throw new ImportError(
      `Cannot import: schemaVersion ${schemaVersion} is newer than this build supports (${SCHEMA_VERSION})`,
    );
  }

  while (schemaVersion < SCHEMA_VERSION) {
    const upgrader = upgraders.get(schemaVersion);
    if (!upgrader) {
      throw new ImportError(
        `Cannot import: no upgrader registered from schemaVersion ${schemaVersion} to ${schemaVersion + 1}`,
      );
    }
    const upgraded = upgrader(current);
    if (!isPlainObject(upgraded)) {
      throw new ImportError(
        `Upgrader from schemaVersion ${schemaVersion} returned a malformed envelope`,
      );
    }
    const nextVersion = upgraded.schemaVersion;
    // Each registered upgrader must advance EXACTLY one version — a gap
    // (nextVersion <= schemaVersion, already impossible for a well-behaved
    // upgrader chain since the missing-upgrader check above would have
    // caught it) or an OVERSHOOT (nextVersion > schemaVersion + 1) would
    // otherwise let a single upgrader silently skip past an intermediate
    // version's own upgrader (or past SCHEMA_VERSION itself). Requiring
    // exactly `schemaVersion + 1` makes the chain walk one step at a time,
    // no matter how many hops separate the envelope's version from
    // `SCHEMA_VERSION`.
    if (
      typeof nextVersion !== 'number' ||
      !Number.isInteger(nextVersion) ||
      nextVersion !== schemaVersion + 1
    ) {
      throw new ImportError(
        `Upgrader from schemaVersion ${schemaVersion} must produce schemaVersion ${schemaVersion + 1} exactly (got ${String(nextVersion)})`,
      );
    }
    current = upgraded;
    schemaVersion = nextVersion;
  }

  // Defense-in-depth: the loop invariant above should already guarantee
  // this, but assert it explicitly before validating against the current
  // schema — a future refactor of the loop must not be able to silently
  // hand an under/over-shot envelope to `ExportEnvelopeSchema`.
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new ImportError(
      `Cannot import: upgrade chain ended at schemaVersion ${schemaVersion}, expected ${SCHEMA_VERSION}`,
    );
  }

  const result = ExportEnvelopeSchema.safeParse(current);
  if (!result.success) {
    throw new ImportError(`Envelope failed validation: ${formatZodIssues(result.error.issues)}`);
  }
  return result.data;
}

/**
 * #1586 — the bundle format's own version. It versions the WRAPPER only: each
 * member is a complete envelope with its own `schemaVersion`/`catalogVersion`
 * and is upgraded on its own by `parseAndUpgradeEnvelope`, so a member schema
 * bump never needs a bundle bump. A future wrapper change bumps this and adds
 * its own upgrade, exactly as `SCHEMA_VERSION` does for a member.
 */
export const BUNDLE_VERSION = 1;

/** The `kind` a bundle declares. Not a resource kind (`RESOURCE_KINDS`): a
 * bundle has no row, no git file and no import of its own — it only carries
 * envelopes that do. */
export const BUNDLE_KIND = 'bundle';

/** #1586 — the most members one bundle may carry: the export route refuses to
 * name more, the import refuses to read more, and the toolbar says so before
 * asking. In `shared`, unlike the server's other caps (`server/limits.ts`),
 * because the web reads it too. */
export const MAX_BUNDLE_ITEMS = 1000;

/** #1586 — the body of `POST /api/pipelines/export`: the pipelines to bundle,
 * in the order the file should carry them. */
export const PipelineBundleExportBodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(MAX_BUNDLE_ITEMS),
});
export type PipelineBundleExportBody = z.infer<typeof PipelineBundleExportBodySchema>;

/**
 * #1586 — several export envelopes in ONE file, which `POST /api/import`
 * accepts and imports all-or-nothing (the Pipelines toolbar's Export). The
 * ADF analogue is "Export ARM template": the whole selection as a file you can
 * import back. A bundle of envelopes, rather than a new multi-resource `data`
 * shape, so each member is byte-for-byte what its single export would be and
 * the importer reuses the one per-kind path every single file takes.
 *
 * Describes what EXPORT emits. It is never the gate on raw input: `items` here
 * are CURRENT-version envelopes, and an older member must be upgraded before it
 * could pass — `parseBundle` is the import gate.
 */
export const ExportBundleSchema = z.object({
  kind: z.literal(BUNDLE_KIND),
  bundleVersion: z.number().int(),
  exportedAt: z.number().int(),
  items: z.array(ExportEnvelopeSchema).min(1),
});
export type ExportBundle = z.infer<typeof ExportBundleSchema>;

/** Whether `raw` (a parsed object or JSON text) declares itself a bundle. Only
 * the declaration: `parseBundle` judges the rest. */
export function isBundleEnvelope(raw: unknown): boolean {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  return isPlainObject(parsed) && parsed.kind === BUNDLE_KIND;
}

/**
 * The bundle counterpart of `parseAndUpgradeEnvelope`: checks the wrapper, then
 * passes EVERY member through `parseAndUpgradeEnvelope` before returning, so a
 * caller that writes nothing until this returns writes nothing for a bundle
 * with one bad member. A member's refusal names its position ("Item 2: …"). A
 * nested bundle is refused there too, as an unknown member kind — bundles do
 * not nest.
 */
export function parseBundle(
  raw: unknown,
  upgraders: UpgraderRegistry = UPGRADERS,
): ExportEnvelope[] {
  const parsed = typeof raw === 'string' ? parseJson(raw) : raw;
  if (!isPlainObject(parsed) || parsed.kind !== BUNDLE_KIND) {
    throw new ImportError('Malformed import: expected a bundle');
  }
  const bundleVersion = parsed.bundleVersion;
  if (typeof bundleVersion !== 'number' || !Number.isInteger(bundleVersion) || bundleVersion < 1) {
    throw new ImportError('Malformed import: missing or invalid bundleVersion');
  }
  if (bundleVersion > BUNDLE_VERSION) {
    throw new ImportError(
      `Cannot import: bundleVersion ${bundleVersion} is newer than this build supports (${BUNDLE_VERSION})`,
    );
  }
  const items = parsed.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new ImportError('Malformed import: a bundle must carry at least one item');
  }
  if (items.length > MAX_BUNDLE_ITEMS) {
    throw new ImportError(
      `Cannot import: a bundle carries at most ${MAX_BUNDLE_ITEMS} items, and this one has ${items.length}`,
    );
  }
  return items.map((item, i) => {
    try {
      return parseAndUpgradeEnvelope(item, upgraders);
    } catch (err) {
      if (err instanceof ImportError) throw new ImportError(`Item ${i + 1}: ${err.message}`);
      throw err;
    }
  });
}
