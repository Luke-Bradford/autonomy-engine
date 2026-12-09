import { canonicalStringify } from './canonical.js';
import type {
  ConnectionExportData,
  DatasetExportData,
  GlobalParamExportData,
  PipelineExportData,
  TriggerExportData,
} from './envelope.js';
// Export `data` is always JSON-safe (it was Zod-parsed from a JSON envelope),
// so `jsonClone` is lossless here.
import { jsonClone } from '../engine/json-clone.js';

/**
 * #3 G5b — the CANONICAL CONTENT FORM of an exported resource: a stable string
 * over ONLY the authoring content of a resource's export `data`, with the
 * identity / local-runtime / volatile fields removed. Two resources compare
 * EQUAL by content iff their content forms are string-equal. This is the
 * primitive the workspace-git reconcile classifier (`workspace-reconcile.ts`)
 * uses to decide "unchanged vs a real edit that mints a new immutable version",
 * and the same primitive the later drift gate (#3 G3 working-copy model) reuses
 * to decide "uncommitted".
 *
 * The comparison is STRING EQUALITY of the canonical form ("parsed-object
 * compare", per the Codex-hardened block). SHA-256 over the form is an explicit
 * FUTURE optimization for large workspaces (equal hash ⇒ compare forms to rule
 * out a collision) — deliberately NOT built here, no consumer needs it yet.
 *
 * The exclusion set is STRUCTURE-AWARE (enumerated per resource LEVEL), never a
 * blanket key-removal — this distinction is load-bearing:
 * - `id`/`resourceId`/`createdAt`/`updatedAt`/`ownerId` at the RESOURCE-envelope
 *   level are machine-specific (each workspace mints its own) → excluded.
 * - `id` on a `node`/`edge`/`container` and `name` on a `param`/`output` are
 *   AUTHOR-assigned graph content, stable across machines → KEPT. A blanket
 *   "strip every `id`" would collapse two genuinely-different graphs to equal
 *   and mint no version for a real edit (silent data loss — the inverse of the
 *   #473 fail-open shape).
 * - `name` (the resource display name) is excluded from the CONTENT form because
 *   the classifier tracks a rename as a distinct signal (`nameChanged`) from a
 *   content edit; folding it in would make a pure rename read as a content edit.
 * - `version`/`pipelineId`/`catalogVersion` on a version, and `requiresSecret`
 *   on a connection, are local/derived state (row numbering, the catalog the doc
 *   was authored under, whether a local secret happens to be present — G8's
 *   readiness charter) → excluded, so they never manufacture spurious churn.
 * - `node.position` is canvas geometry, never behaviour → excluded (else a
 *   node-drag would mint a version + a Publish candidate — the v2 hardened note).
 *
 * A binding IS content and stays IN the form: a `trigger.pipelineVersionId` /
 * `node.call.pipelineVersionId` / `node.connectionId` — and, M1 (#1104), each end
 * of `node.connectionIds` — is a `resourceId` in an export (remapped by
 * `serializeWorkspace`), which is stable across machines, so a rebind is a real
 * change the classifier must see. Node-level exclusion is `position` alone, so
 * the pair participates automatically; what it needed was the remap, not an
 * entry here. Envelope-level fields
 * (`schemaVersion`, `catalogVersion`, `exportedAt`) never enter — the form is
 * computed over `data`, not the whole envelope.
 *
 * `enabled` STAYS content here (#3 G7, #668 RESOLVED): a trigger's `enabled` is
 * authored intent on the export wire, so a committed enable/disable on a BOUND
 * trigger propagates on pull and reads as an `update`. The G7/G8 readiness gate
 * can LOCALLY force `enabled:false` for an absent binding, which would otherwise
 * churn a force-disabled unbound trigger as a perpetual `update` — but that is
 * NOT fixed by excluding `enabled` (the churn's real driver is the dangling
 * BINDING field, not `enabled`). It is fixed one layer up, in the SERVER reconcile
 * (`server/src/portability/trigger-content.ts` `normalizedTriggerContentForm`):
 * an incoming trigger whose binding does not resolve is normalized to
 * (null, disabled) — resolved space — BEFORE this raw form is computed, so it
 * matches what the apply persists. This raw form stays a pure branch-vs-branch
 * comparator; the resolution domain is a server concept, so it lives server-side.
 *
 * A webhook trigger's secret-PRESENCE (#3 G8b, #674 RESOLVED) is LOCAL readiness
 * state, never authoring content — the `requiresSecret` shape one level down. An
 * exported webhook config always has `secretRef` stripped
 * (`WebhookPublicConfigSchema`), so a trigger WITH a local secret serializes
 * `webhook: {}` while a fresh cross-workspace CREATE (which cannot reconstruct the
 * secret — `NewTriggerSchema.webhook` requires `secretRef`) forces `webhook:
 * null`. `{}` ≠ `null` would churn a `update` on every import forever. So
 * `triggerContentForm` collapses an EMPTY webhook object to `null`: the two
 * secret-presence states compare equal, exactly as `connectionContentForm`
 * excludes `requiresSecret`. A NON-empty webhook config (a future non-secret
 * catchall field — the schema is `.catchall(z.unknown())`) is real authoring
 * content and is KEPT, so this stays structure-aware, never the #473 fail-open
 * shape of blanket-dropping the whole `webhook` key.
 */

/** Delete a fixed set of keys from a plain object in place. Typed as `unknown`
 * so it can drop fields the static type marks as required (they are excluded
 * from the content form on purpose). */
function omitKeys(value: unknown, keys: readonly string[]): void {
  const record = value as Record<string, unknown>;
  for (const key of keys) delete record[key];
}

/** Resource-envelope-level identity/volatile fields (a pipeline row, a
 * connection, a trigger). NOT applied to nested nodes/edges/containers. */
const RESOURCE_VOLATILE = [
  'id',
  'resourceId',
  'ownerId',
  'name',
  'createdAt',
  'updatedAt',
] as const;

/** Per-version identity/derived fields inside a pipeline's `versions[]`. */
const VERSION_VOLATILE = [
  'id',
  'resourceId',
  'pipelineId',
  'version',
  'catalogVersion',
  'createdAt',
  // #3 G6b — git provenance (source commit/branch/path/blob) is machine-local
  // derived state, not authoring content. The branch (export) side never carries
  // it (`PipelineVersionExportSchema` strips it), but the DB side (`dbVersionForm`
  // spreads a stored `PipelineVersion`) DOES, so it must be scrubbed here too —
  // otherwise every existing version's DB content form would differ from its
  // branch form and every re-pull would misfire a spurious duplicate-version mint.
  'sourceCommit',
  'sourceBranch',
  'sourceFilePath',
  'sourceBlobSha',
  // F10 audit facts belong to the local interactive save, never the portable
  // authoring document. Stored rows have them while exports intentionally do
  // not, so both content forms must exclude them.
  'authorId',
  'changeNote',
] as const;

/**
 * #3 G5c — the content form of a SINGLE pipeline version's authoring doc (nodes,
 * edges, containers, params, outputs), with the version-level identity/derived
 * fields and per-node canvas geometry removed. Separated from
 * `pipelineContentForm` because the reconcile APPLY must decide "mint a new
 * immutable version" from the VERSION doc alone, independently of the pipeline
 * ROW fields (`name`/`concurrency`) — a `concurrency`-only change must patch the
 * row WITHOUT minting a spurious immutable version. Operates on a value already
 * in the export/`resourceId` space (bindings are `resourceId`s), so both sides
 * of the apply's diff run through the SAME serialize+parse path and compare
 * apples-to-apples.
 */
/** Strip a version's identity/derived fields + per-node canvas geometry, IN
 * PLACE — the single definition of "a version's authoring content", shared by
 * `pipelineVersionContentForm` and `pipelineContentForm` so the two can never
 * drift on what a version's content is. */
function scrubVersion(version: { nodes: unknown[] }): void {
  omitKeys(version, VERSION_VOLATILE);
  omitEmptyLateFields(version);
  for (const node of version.nodes) omitKeys(node, ['position']);
}

/**
 * Delete a version's LATE fields IN PLACE when they hold their empty value, so
 * "absent" and "empty" are the same content. The late fields are the ones that
 * joined the version doc after git serialization existed: `variables` (#844 V1,
 * spec V-D2), and `description` + `annotations` (#1 F8a).
 *
 * Every file committed before a field existed lacks its key, every
 * `sourceBlobSha` hashes a file without it, and every drift/`superseded`
 * decision compares content forms built from such files. Written as
 * `variables: []` or `description: ''`, every existing pipeline would read as
 * changed, and the next Commit would rewrite every file with no real change.
 * (`containers` never needed this: it predates git serialization.)
 *
 * #1477 — a connection's `description` + `annotations` are late fields in the
 * same sense, and go through this same helper (a connection never has
 * `variables`, so that line is inert for it).
 *
 * The ONE definition, applied at both places that matter: the content form
 * (`scrubVersion`) and the bytes of a serialized file (`serializePipeline`, and
 * the portable export for the same shape). A non-empty value is left untouched,
 * because then it is content.
 */
export function omitEmptyLateFields(version: object): void {
  const doc = version as { variables?: unknown; annotations?: unknown; description?: unknown };
  if (Array.isArray(doc.variables) && doc.variables.length === 0) delete doc.variables;
  if (Array.isArray(doc.annotations) && doc.annotations.length === 0) delete doc.annotations;
  if (doc.description === '') delete doc.description;
}

/**
 * #1380 — the ROW's counterpart to `omitEmptyLateFields`: a pipeline with no
 * folder is written WITHOUT the key. A DB row always carries `folder: null`, and
 * every pipeline file committed before #1380 has no key at all, so leaving the
 * null in would change the bytes (and the content form) of every one of them.
 * Applied in the same places: the content form, `serializePipeline`, and the
 * portable export. A literal `null` in a hand-written file is dropped too, so it
 * compares equal to an absent key.
 */
export function omitEmptyRowFields(pipeline: object): void {
  const row = pipeline as { folder?: unknown };
  if (row.folder === null || row.folder === undefined) delete row.folder;
}

export function pipelineVersionContentForm(
  version: PipelineExportData['versions'][number],
): string {
  const clone = jsonClone(version);
  scrubVersion(clone);
  return canonicalStringify(clone);
}

/**
 * #983 — the content form of a pipeline's ROW fields alone (`versions` emptied).
 * The reconcile preview needs "would anything but the version trail be written",
 * because a branch whose version doc this workspace already holds still forces a
 * row PATCH if e.g. `concurrency` differs — a real write, and not a `superseded`
 * no-op. Deliberately derived from `pipelineContentForm` rather than naming the
 * row fields: whatever the row grows next is covered without anyone remembering
 * to come back here. Note `name` is already excluded (it is `RESOURCE_VOLATILE`)
 * — the reconcile carries the name difference as its own independent signal.
 *
 * This is WIDER than the apply's `rowPatch` (`name` + `concurrency` + `folder`) by design,
 * and one field makes that concrete today: `strippedConnectionRefs`, which this
 * app's own commit path always writes as `[]` and the apply never reads. A
 * hand-authored branch file carrying a non-empty one therefore previews as
 * `update` where the apply would do nothing. That is the direction to be wrong
 * in — the preview over-states a write rather than promising a no-op ahead of a
 * real one — and it is the same fallback every future row field gets until
 * someone decides otherwise here.
 */
export function pipelineRowContentForm(data: PipelineExportData): string {
  return pipelineContentForm({ ...data, versions: [] });
}

export function pipelineContentForm(data: PipelineExportData): string {
  const clone = jsonClone(data);
  omitKeys(clone.pipeline, RESOURCE_VOLATILE);
  omitEmptyRowFields(clone.pipeline);
  for (const version of clone.versions) scrubVersion(version);
  return canonicalStringify(clone);
}

export function connectionContentForm(data: ConnectionExportData): string {
  const clone = jsonClone(data);
  // `requiresSecret` is derived from whether a LOCAL secret happens to be
  // present (G8's readiness concern), not authoring content — exclude it so a
  // machine that has not re-entered the secret does not churn every connection.
  omitKeys(clone, [...RESOURCE_VOLATILE, 'requiresSecret']);
  // #1477 — an empty description or annotation list is the absent key, as on a
  // pipeline version: a file committed before the fields existed has neither,
  // and a hand-written `""` / `[]` means the same thing.
  omitEmptyLateFields(clone);
  return canonicalStringify(clone);
}

/**
 * #1114 (M2) — a dataset's content form. Straight `RESOURCE_VOLATILE` exclusion
 * and nothing else: a dataset has no local-readiness field to strip (the reason
 * `connectionContentForm` also drops `requiresSecret`).
 *
 * `connectionId` IS part of the content, and correctly so — it is already in
 * export space here (a stable `resourceId`, remapped by `serializeDataset`), so
 * two machines whose local connection ids differ still agree on the hash. It is
 * a real authoring fact: re-pointing a dataset at a different store IS a change.
 */
export function datasetContentForm(data: DatasetExportData): string {
  const clone = jsonClone(data);
  omitKeys(clone, RESOURCE_VOLATILE);
  return canonicalStringify(clone);
}

/**
 * #844 GL6 — a global parameter's content form: its `type`, `value` and
 * `description`. `name` is left out as for every kind (`RESOURCE_VOLATILE`), so
 * a difference in the name's spelling is a rename, never a content change.
 */
export function globalParamContentForm(data: GlobalParamExportData): string {
  const clone = jsonClone(data);
  omitKeys(clone, RESOURCE_VOLATILE);
  return canonicalStringify(clone);
}

export function triggerContentForm(data: TriggerExportData): string {
  const clone = jsonClone(data);
  omitKeys(clone, RESOURCE_VOLATILE);
  // #1483 — `pin` and absent are the same binding (every pre-#1483 file carries
  // no key), so neither enters the form and no existing trigger reads as changed.
  if (clone.versionBinding === undefined || clone.versionBinding === 'pin') {
    delete clone.versionBinding;
  }
  // #1408 OR17 — likewise a null `storageEvent` and an absent one (every file
  // written before the field) are the same, so neither enters the form.
  if (clone.storageEvent === undefined || clone.storageEvent === null) {
    delete (clone as { storageEvent?: unknown }).storageEvent;
  }
  // #3 G8b (#674) — collapse an EMPTY webhook config to null: `{}` (secret
  // present locally, stripped on export) and `null` (no secret) are the same
  // secret-presence readiness signal, not authoring content. A non-empty config
  // (a non-secret catchall field) is real content and stays untouched.
  if (
    clone.webhook !== null &&
    typeof clone.webhook === 'object' &&
    Object.keys(clone.webhook).length === 0
  ) {
    clone.webhook = null;
  }
  return canonicalStringify(clone);
}
