import {
  BUNDLE_KIND,
  BUNDLE_VERSION,
  CATALOG_VERSION,
  ConnectionExportDataSchema,
  ExportEnvelopeSchema,
  PipelineExportDataSchema,
  SCHEMA_VERSION,
  TriggerExportDataSchema,
  omitPinBinding,
  WebhookPublicConfigSchema,
  interpolationMode,
  type ConnectionExportData,
  type ExportBundle,
  type ExportEnvelope,
  type Node,
  type NodeExport,
  type Pipeline,
  type PipelineVersion,
  type PipelineVersionExport,
  type TriggerExportData,
  omitEmptyLateFields,
  omitEmptyRowFields,
} from '@autonomy-studio/shared';
import {
  getConnection,
  getDataset,
  getGlobalParam,
  getPipeline,
  getTrigger,
  listPipelineVersions,
} from '../repo/index.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { serializeDataset, serializeGlobalParam } from './workspace-serialize.js';
import type { Db } from '../repo/types.js';

/** A LITERAL `connectionId` is nulled on export — a concrete connection id from
 * another workspace is meaningless; the importer re-binds to their OWN
 * connections (see `NodeExportSchema`). Any node whose ORIGINAL literal
 * `connectionId` was non-null (i.e. actually stripped, not just absent) has
 * its id added to `strippedIds` so the envelope's `strippedConnectionRefs`
 * can later tell the importer exactly which nodes need a connection
 * rebind — as opposed to every node, which would false-positive-flood nodes
 * that never referenced a connection.
 *
 * #2 L13a — a `${}` `connectionId` (dynamic routing) is PORTABLE: it references
 * run params/outputs, not a concrete env-specific connection row, so it is
 * PRESERVED across the export boundary rather than nulled — nulling it would
 * silently destroy the authored routing (import would restore no connection),
 * exactly the fail-open "manufacture an absent fact" this codebase refuses. A
 * preserved dynamic id needs no rebind, so it is NOT added to `strippedIds`.
 * `interpolationMode` is the SSOT literal-vs-dynamic classifier (`$$`-escaped
 * text is `literal`) — the same one `literalCallTargets` uses for call targets. */
/**
 * M1 (#1104) — the same literal-vs-`${}` rule as `stripNodeConnectionId`,
 * applied PER END of the paired binding. Each end is decided on its own: a copy
 * whose source routes dynamically and whose sink is pinned to a concrete row
 * exports as `{ source: '${…}', sink: null }`, preserving the portable half
 * instead of nulling the pair as a unit.
 *
 * Returns whether ANY end was a stripped literal, so the caller can flag the
 * node in `strippedConnectionRefs`. That list is node-granular (a flat array of
 * node ids), so a node with one stripped end and one preserved end is flagged
 * whole — deliberately imprecise rather than a schema change: the flag means
 * "this node needs a look at its connection bindings", and over-pointing at a
 * two-connection node costs the importer one glance. Under-pointing would cost
 * them a silently unbound sink.
 */
function stripNodeConnectionPair(
  node: Node,
  pair: NonNullable<Node['connectionIds']>,
  strippedIds: Set<string>,
): NodeExport {
  // `connectionIds` is NOT destructured out — the return below rebuilds it from
  // the classified ends, so excluding it here would be redundant. Only
  // `connectionParams` must go: it is refused alongside a pair at save
  // (`engine/params.ts`), so it is never re-exported. Same `void` idiom as
  // `stripNodeConnectionId` below (this file's existing convention; a leading
  // `_` is not exempt under this repo's `no-unused-vars` config).
  const { connectionParams, ...rest } = node;
  void connectionParams;
  let stripped = false;
  const portableEnd = (id: string): string | null => {
    if (interpolationMode(id).mode !== 'literal') return id;
    stripped = true;
    return null;
  };
  // Both ends are evaluated BEFORE the flag is read — `&&`/`||` short-circuiting
  // would skip the second end's classification entirely.
  const source = portableEnd(pair.source);
  const sink = portableEnd(pair.sink);
  // #1600 OR41 C6c-1a — the optional log end: omitted when absent, never `null`.
  const log = pair.log === undefined ? {} : { log: portableEnd(pair.log) };
  if (stripped) strippedIds.add(node.id);
  return { ...rest, connectionId: null, connectionIds: { source, sink, ...log } };
}

function stripNodeConnectionId(node: Node, strippedIds: Set<string>): NodeExport {
  // M1 (#1104) — the PAIRED binding takes its own path. The two are mutually
  // exclusive on one node (`engine/params.ts` refuses both), so this is a fork,
  // not a second field to thread through the singular's branches.
  if (node.connectionIds !== undefined) {
    return stripNodeConnectionPair(node, node.connectionIds, strippedIds);
  }
  const { connectionId, ...rest } = node;
  if (connectionId != null && interpolationMode(connectionId).mode !== 'literal') {
    // Dynamic (`${}`) — portable, keep it (and any `connectionParams`: they
    // bind against whatever the expression routes to, so they are portable
    // with it), no rebind needed.
    return { ...rest, connectionId };
  }
  if (connectionId != null) strippedIds.add(node.id);
  // #2 L13b — a nulled (literal, env-specific) connectionId takes its
  // `connectionParams` with it: the write gate refuses bindings without a
  // connectionId (silently-inert config), so keeping them would make every
  // re-import of this envelope roll back. The node is already flagged in
  // `strippedConnectionRefs`; the rebind workflow is where bindings get
  // re-authored against the NEW connection's declared allowlist.
  const { connectionParams, ...portable } = rest;
  void connectionParams;
  return { ...portable, connectionId: null };
}

/**
 * M3 (#1117, data-movement spec §3) — the L13a literal-vs-`${}` rule applied to
 * the paired dataset ADDRESS, per end. A literal dataset id is a local primary
 * key and is nulled; a `${}` id names an expression rather than an environment,
 * so it is PORTABLE and preserved verbatim. Identical to the connection rule
 * above; that is the point of §3 rather than a coincidence.
 *
 * COMPOSED over `stripNodeConnectionId`'s result instead of living inside one of
 * its branches, and that is load-bearing. `connectionId` and `connectionIds` are
 * a FORK (mutually exclusive, so a pair takes its own return path), but
 * `datasetIds` is ORTHOGONAL to both — a copy binds two stores AND two
 * addresses, a lookup will bind one store and one address. Adding a dataset arm
 * to any single branch would silently drop the field on the other two.
 *
 * No `strippedIds` set, unlike the connection rule. That list exists only
 * because the singular `connectionId` is nulled on EVERY node whether or not it
 * was ever bound, so "needs a rebind" is underivable from the export. Here the
 * key is present only when the node binds a pair, so a null end IS the flag and
 * `import.ts` reads it directly.
 */
function stripNodeDatasetIds(node: NodeExport): NodeExport {
  if (node.datasetIds === undefined) return node;
  const portableEnd = (id: string | null): string | null =>
    id !== null && interpolationMode(id).mode !== 'literal' ? id : null;
  // M12 slice 1 (#1220) — an ABSENT sink stays absent. Mapping it through
  // `portableEnd` (or a `?? null`) would emit `sink: null`, which the importer
  // reads as "export stripped a literal" and drops the whole pair on — losing a
  // source-only node's binding silently. `envelope.ts` states the two meanings.
  const { source: rawSource, sink } = node.datasetIds;
  // #1600 C1q — an ABSENT source (beside an inline source) stays absent too.
  const source = rawSource === undefined ? undefined : portableEnd(rawSource);
  const portableSink = sink === undefined ? undefined : portableEnd(sink);
  // #1144 — a nulled end means the importer drops the pair WHOLE (`import.ts`),
  // so its `datasetParams` could never bind again. They are dropped here too,
  // rather than left riding in the envelope as override values (a file path, a
  // bind value) for an address the export has already declared stripped.
  const { datasetParams, ...rest } = node;
  const pairSurvives = source !== null && portableSink !== null;
  return {
    ...rest,
    ...(datasetParams !== undefined && pairSurvives ? { datasetParams } : {}),
    datasetIds: {
      ...(source === undefined ? {} : { source }),
      ...(portableSink === undefined ? {} : { sink: portableSink }),
    },
  };
}

function toPipelineVersionExport(
  version: PipelineVersion,
  strippedIds: Set<string>,
): PipelineVersionExport {
  const exported: PipelineVersionExport = {
    ...version,
    nodes: version.nodes.map((node) =>
      stripNodeDatasetIds(stripNodeConnectionId(node, strippedIds)),
    ),
  };
  // #844 V1 — the same file shape as a workspace-git file (`serializePipeline`).
  omitEmptyLateFields(exported);
  return exported;
}

/**
 * Exports a pipeline + ALL of its immutable `PipelineVersion`s as a
 * version-stamped envelope. Owner-checked first (404, matching
 * `requireOwned`, if `id` doesn't exist or isn't owned by `ownerId`). Every
 * version's node `connectionId`s are nulled (see `stripNodeConnectionId`),
 * and the ids of the nodes that actually HAD one are carried in
 * `data.strippedConnectionRefs` so the importer can report an
 * `unresolvedConnectionRef` attention item only for those nodes, not every
 * node. Runs/triggers bound to this pipeline are NOT included — per-entity
 * export only, no dependency-bundling.
 */
export function exportPipeline(db: Db, id: string, ownerId: string): ExportEnvelope {
  const pipeline = getPipeline(db, id);
  if (!pipeline || pipeline.ownerId !== ownerId) throw new NotFoundError('pipeline', id);

  const strippedConnectionRefs = new Set<string>();
  const versions = listPipelineVersions(db, pipeline.id).map((version) =>
    toPipelineVersionExport(version, strippedConnectionRefs),
  );

  // #1380 — a top-level pipeline exports with no `folder` key (the same bytes
  // as before folders existed); `serializePipeline` applies the same rule.
  const row: Partial<Pipeline> = { ...pipeline };
  omitEmptyRowFields(row);

  return ExportEnvelopeSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    catalogVersion: CATALOG_VERSION,
    kind: 'pipeline',
    exportedAt: Date.now(),
    data: PipelineExportDataSchema.parse({
      pipeline: row,
      versions,
      strippedConnectionRefs: Array.from(strippedConnectionRefs),
    }),
  });
}

/**
 * #1586 — several pipelines as ONE importable file: a bundle whose members are
 * exactly what `exportPipeline` returns for each (each with its own
 * `exportedAt`; the bundle carries its own too). Ids are de-duplicated, first
 * occurrence kept, so the file follows the order the caller asked in. Any id
 * that is missing or not this owner's 404s the whole request, as a single
 * export does — never a quietly shorter file.
 */
export function exportPipelineBundle(
  db: Db,
  ids: readonly string[],
  ownerId: string,
): ExportBundle {
  // Not re-parsed through `ExportBundleSchema`: every member already passed
  // `ExportEnvelopeSchema.parse` in `exportPipeline`, and the wrapper is built
  // here from constants — a second walk of up to 1000 pipelines buys nothing.
  return {
    kind: BUNDLE_KIND,
    bundleVersion: BUNDLE_VERSION,
    exportedAt: Date.now(),
    items: Array.from(new Set(ids)).map((id) => exportPipeline(db, id, ownerId)),
  };
}

/**
 * Exports a connection as a version-stamped envelope. `secretRef` is NEVER
 * exported (no plaintext, no ciphertext, not even the opaque ref) — replaced
 * with `requiresSecret` so the importing UI knows a secret must be
 * re-entered before this connection can call its provider.
 */
export function exportConnection(db: Db, id: string, ownerId: string): ExportEnvelope {
  const connection = getConnection(db, id);
  if (!connection || connection.ownerId !== ownerId) throw new NotFoundError('connection', id);

  const { secretRef, ...rest } = connection;
  // #1477 — empty description / annotations omitted, as in the git file.
  omitEmptyLateFields(rest);
  const data: ConnectionExportData = ConnectionExportDataSchema.parse({
    ...rest,
    requiresSecret: secretRef !== null,
  });

  return ExportEnvelopeSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    catalogVersion: CATALOG_VERSION,
    kind: 'connection',
    exportedAt: Date.now(),
    data,
  });
}

/**
 * Exports a trigger as a version-stamped envelope. `pipelineVersionId` is
 * nulled (cross-workspace binding is meaningless — re-bind on the receiving
 * side), `webhook.secretRef` is stripped (via `WebhookPublicConfigSchema`,
 * same as `TriggerPublicSchema`) and a storage watch names its connection by
 * `resourceId`.
 */
export function exportTrigger(db: Db, id: string, ownerId: string): ExportEnvelope {
  const trigger = getTrigger(db, id);
  if (!trigger || trigger.ownerId !== ownerId) throw new NotFoundError('trigger', id);

  const webhook = trigger.webhook ? WebhookPublicConfigSchema.parse(trigger.webhook) : null;
  // #1408 OR17 — the watched connection travels by its resourceId, as a
  // dataset's store does (`exportDataset`), so the importer's own copy of that
  // connection is found. One that is gone leaves no watch.
  const watch = trigger.storageEvent;
  const watched = watch === null ? null : getConnection(db, watch.connectionId);
  const storageEvent =
    watch === null || watched === null || watched.ownerId !== ownerId
      ? null
      : { ...watch, connectionId: watched.resourceId };
  const data: TriggerExportData = omitPinBinding(
    TriggerExportDataSchema.parse({
      ...trigger,
      pipelineVersionId: null,
      webhook,
      storageEvent,
    }),
  );

  return ExportEnvelopeSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    catalogVersion: CATALOG_VERSION,
    kind: 'trigger',
    exportedAt: Date.now(),
    data,
  });
}

/**
 * #1143 — exports a dataset as a version-stamped envelope.
 *
 * The ONE single-file export that carries a cross-entity ref instead of nulling
 * it. Every other kind here nulls its refs because its import can land them
 * null and let the importer rebind afterwards; `Dataset.connectionId` is NOT
 * NULL, so there is no such state to land in. The store is written as the
 * connection's stable `resourceId` — the portable address, never this
 * workspace's local key — by REUSING `serializeDataset`, the git form's
 * serializer, so the two paths cannot drift. `importDatasetEnvelope` resolves
 * it back (or takes the importer's explicit choice).
 *
 * The store is looked up and owner-checked FIRST, and a missing or foreign one
 * is a 400 naming it: `serializeDataset` would otherwise throw an unmapped
 * `UnserializableRefError` (a 500), and a foreign connection's resourceId must
 * never be written into this owner's file.
 */
export function exportDataset(db: Db, id: string, ownerId: string): ExportEnvelope {
  const dataset = getDataset(db, id);
  if (!dataset || dataset.ownerId !== ownerId) throw new NotFoundError('dataset', id);

  const connection = getConnection(db, dataset.connectionId);
  if (!connection || connection.ownerId !== ownerId) {
    throw new BadRequestError(
      `dataset "${dataset.name}" cannot be exported: its store connection ` +
        `"${dataset.connectionId}" no longer exists — pick a store for it, then export it`,
    );
  }

  const envelope = serializeDataset(dataset, {
    versionResourceId: new Map(),
    connectionResourceId: new Map([[connection.id, connection.resourceId]]),
    datasetResourceId: new Map(),
  });
  return ExportEnvelopeSchema.parse({ ...envelope, exportedAt: Date.now() });
}

/**
 * #844 GL6 — one global parameter's export file (spec GL-D6): the SAME bytes its
 * git file holds (`serializeGlobalParam`), stamped with `exportedAt`. It carries
 * no id and no owner, so nothing needs remapping. A pipeline export carries no
 * globals; importing one that reads a global the target lacks is refused by the
 * save gate, naming the global.
 */
export function exportGlobalParam(db: Db, id: string, ownerId: string): ExportEnvelope {
  const param = getGlobalParam(db, id);
  if (!param || param.ownerId !== ownerId) throw new NotFoundError('global parameter', id);
  return ExportEnvelopeSchema.parse({ ...serializeGlobalParam(param), exportedAt: Date.now() });
}
