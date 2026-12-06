import {
  GlobalParamCreateBodySchema,
  GlobalParamExportDataSchema,
  GlobalParamPatchBodySchema,
  GlobalParamValueSchema,
  NewTriggerSchema,
  RESOURCE_KINDS,
  STORAGE_EVENT_CONNECTION_KINDS,
  connectionContentForm,
  datasetContentForm,
  globalParamContentForm,
  globalParamNameDefect,
  globalParamResourceId,
  interpolationMode,
  pipelineVersionContentForm,
  triggerContentForm,
  windowBindingErrors,
  type ConnectionKind,
  type NewTrigger,
  type Node,
  type NodeExport,
  type PipelineVersion,
  type PipelineVersionExport,
  type ResourceKind,
  type StorageEventConfig,
  type Trigger,
  type TriggerExportData,
  type WorkspaceGitAppliedAction,
  type WorkspaceGitAppliedResource,
  type WorkspaceGitApplyResult,
  type WorkspaceGitArchivedResult,
  type WorkspaceGitDeferredResource,
  type WorkspaceParseDiagnostic,
  formatZodIssues,
} from '@autonomy-studio/shared';
import { ZodError } from 'zod';
import { archivePipeline } from '../repo/archive.js';
import {
  connectionNotReadyReason,
  createConnection,
  getConnection,
  getConnectionByResourceId,
  listConnections,
  updateConnection,
} from '../repo/connections.js';
import {
  createDataset,
  getDatasetByResourceId,
  listDatasets,
  updateDataset,
} from '../repo/datasets.js';
import {
  regateTriggersForConnection,
  unreadyConnectionsForVersion,
} from '../run/connection-readiness.js';
import {
  createPipeline,
  getPipelineByResourceId,
  listPipelines,
  restorePipeline,
  updatePipeline,
} from '../repo/pipelines.js';
import {
  createPipelineVersion,
  getLatestPipelineVersion,
  listPipelineVersions,
  listVersionResourceIds,
} from '../repo/pipeline-versions.js';
import {
  createGlobalParam,
  listOwnerGlobalParams,
  updateGlobalParam,
} from '../repo/global-params.js';
import { createTrigger, getTriggerByResourceId, updateTrigger } from '../repo/triggers.js';
import type { Db } from '../repo/types.js';
import { globalParamConflict } from './global-param-conflict.js';
import { enabledForReadiness, normalizedTriggerContentForm } from './trigger-content.js';
import { classifyWorkspace } from './workspace-reconcile.js';
import {
  latestVersion,
  parseWorkspaceFiles,
  unserializableDiagnostic,
  type ParsedWorkspace,
} from './workspace-parse.js';
import {
  compareStoredVersion,
  dbVersionForm,
  serializeTrigger,
  serializeWorkspaceTolerant,
  type OwnerRefMaps,
} from './workspace-serialize.js';
import { mapLiteralRef } from './ref-remap.js';

/**
 * #3 G5c-1 — the transactional reconcile APPLY write-path: the WRITE inverse of
 * `serializeWorkspace` (G3a) and the consumer of the G5b reconcile CLASSIFIER.
 * Takes the parsed branch snapshot (`parseWorkspaceFiles` over the committed
 * managed files) and reconciles it INTO the owner's DB working copy, atomically:
 * every write lands in ONE `db.transaction`, so a mid-way refusal (an invalid
 * doc, an unresolved ref, a cyclic call chain) leaves the DB exactly as it was.
 *
 * What this slice applies (spec #3 G5, table row G5):
 * - CONNECTIONS: create (preserving the file's `resourceId`) / update / rename.
 * - PIPELINES: create / RESTORE-onto-archived (spec note 1: a soft-archived
 *   pipeline whose file reappears classifies `create` because serialize omits
 *   archived — the apply un-archives the existing row rather than minting a
 *   duplicate under the same `resourceId`) / update (mint a NEW immutable
 *   version, preserving the file's version `resourceId`) / rename / concurrency.
 * - ARCHIVE: a DB pipeline whose file is ABSENT from the branch → `archivePipeline`
 *   (soft-delete + disable dependent triggers), reusing the G5a service.
 *
 * #3 G5c-2 (#670) — TRIGGERS now apply too (create / update / rename), AFTER the
 * pipeline version mints so the version map is complete for the binding remap:
 * - `trigger.pipelineVersionId` is remapped resourceId → DB id via the same
 *   `versionById` the node call-refs use (owner versions ∪ in-batch mints). A
 *   `null` binding stays null; anything that does not resolve to a real owned
 *   version — an unresolved resourceId, or a hand-crafted `${}` (a trigger
 *   binding is a FK, never dynamic — see `resolveTriggerBinding`) — reconciles to
 *   null (unbound) rather than aborting: the G7 "absent → disabled" charter, NOT
 *   the node-ref hard-abort. Any resulting NULL binding forces `enabled:false`
 *   (belt: an unbound trigger must never be enabled; the P4 scheduler's
 *   null-check is the primary guard).
 * - Cross-field mode-consistency is forced exactly as `portability/import.ts`
 *   does (a collab branch is hand-editable, and `updateTrigger` re-parses through
 *   the LENIENT `TriggerSchema`, so an inconsistent row would otherwise persist
 *   and then 400 on every subsequent PATCH): `windowBindingErrors` on a
 *   non-tumbling trigger REFUSES the apply; `event` is nulled off event-mode and
 *   `window` off tumbling-mode. The full resolved write is ALSO re-validated
 *   through `NewTriggerSchema` on the update path so the concurrency (`parallel
 *   ⇒ max`) and param-binding (`${trigger.*}`-only) write rules the CREATE path
 *   gets for free are enforced symmetrically (not silently laundered by the
 *   lenient update).
 * - `webhook` is never reconstructed from the branch (the file carries only the
 *   PUBLIC config — no `secretRef`, which `NewTriggerSchema` requires): CREATE
 *   starts a webhook trigger with no secret (operator provisions it, G8); UPDATE
 *   PRESERVES the existing local `webhook` when the trigger stays webhook-mode
 *   (never dropping a local secret) and clears it on a mode change away.
 *
 * #3 G7 — a force-disabled unbound trigger (branch: enabled+bound to an ABSENT
 * version, DB: disabled+null) is now IDEMPOTENT: the content compare below runs
 * the incoming trigger through `normalizedTriggerContentForm` (resolved space —
 * an unresolvable binding folds to (null, disabled), matching the persisted row),
 * so it re-classifies `unchanged`, not a perpetual `update`.
 *
 * #3 G8b-3 — the connection-READINESS gate on the import path (the routes-external
 * twin of the G8b-1 enable gate + the G8b-2 reverse gate). Secrets never travel in
 * git, so an imported secret-requiring connection lands `needs_secret` (unready):
 * - FORWARD: a branch trigger bound to a version whose connections are unready is
 *   force-disabled (`enabled:false`), spec 120-123 "imports disabled" — NOT a
 *   route-style refusal. Idempotent: the content compare folds the incoming
 *   `enabled`→false on readiness (`connectionsReadyForBinding`), the SAME fact the
 *   write folds, so a still-unready re-import re-classifies `unchanged`; once the
 *   secret is supplied locally, it re-classifies `updated` and re-enables.
 * - REVERSE: after the trigger loop, any connection this import left unready
 *   disables its pre-existing DB (non-branch) dependent enabled triggers via
 *   `regateTriggersForConnection` (the branch's own were already forward-disabled).
 * The DISPATCH gate (G8a) backstops both. The PREVIEW folds identically via
 * `readyVersionResourceIds` (parity), with one documented residual there (an
 * existing trigger rebound to a co-created-this-branch version — apply-authoritative).
 *
 * Remaining DOCUMENTED non-idempotency (re-classifies `update` on the next import
 * until the branch is hand-fixed — honest, not a silent write): a mode-inconsistency
 * the apply force-corrected (branch keeps the field, DB nulled it). (The webhook
 * cross-workspace CREATE churn is RESOLVED — #674, G8b-1 — by `triggerContentForm`
 * collapsing an empty webhook `{}` to null.) The `deferred` result array now has
 * NO producers (every recognised resource is applied); it is retained in the
 * contract for forward-compatibility.
 *
 * Inverse ref-remap (the precise inverse of `serializeWorkspace`'s `remapNode`):
 * a node's `connectionId` and `call.pipelineVersionId` are stable `resourceId`s
 * on the wire — resolved back to concrete DB ids via owner-scoped maps built
 * from the owner's own rows PLUS everything created in THIS apply. A `${}`
 * dynamic ref is preserved verbatim (it routes on run values; `interpolationMode`
 * is the SSOT, exactly as serialize decides it); a `null` connection ref stays
 * absent. A non-null LITERAL ref that resolves to nothing FAILS the whole apply
 * loudly (`WorkspaceApplyError`) — never a silent `null` (the #473 fail-open
 * shape; symmetric to serialize's `WorkspaceSerializeError`).
 *
 * Fail-closed on a corrupt branch: if the parse produced ANY diagnostic
 * (unparseable / duplicate-resourceId / unknown-dir), the whole import is
 * REFUSED (`refused: true`, nothing written) rather than partially applying a
 * known-broken tree — the merge-gate "a `gh` failure is never CI-green" posture.
 */

/**
 * #1110 — WHOSE FAULT the refusal is, and therefore what the operator is told.
 *
 * - `conflict` — the committed branch and the workspace disagree about something
 *   the OPERATOR can fix: a ref naming a resource that is on neither side, a
 *   cyclic `call_pipeline` chain, window bindings on a non-tumbling trigger, a
 *   version id reused across two pipelines. Edit the file, commit, re-import.
 *   Answered `409 conflict` WITH the message (`errors.ts`).
 * - `internal` — an invariant of this module broke. Nothing the caller did can
 *   fix it, and the message describes our own code, not their branch. Answered
 *   by the generic `500 internal_error`, message-less, logged at `error`.
 *
 * Required and positional-FIRST rather than an optional field defaulting to
 * `conflict`: a new throw site must state which it is. A default would silently
 * classify the next internal invariant break as an operator's mistake — the
 * "an absent fact must never be manufactured as a benign default" rule (#473).
 */
export type WorkspaceApplyFault = 'conflict' | 'internal';

/**
 * A branch reference (a node's connection / call ref) that is a non-null LITERAL
 * `resourceId` resolving to no owned row and nothing created in this apply — a
 * broken/incomplete branch. Aborts the atomic apply. Also thrown for a cyclic
 * `call_pipeline` chain among co-created pipelines, which has no valid mint
 * order, and for the version-id collisions the pipeline phase refuses.
 *
 * `fault` decides the HTTP surface — see `WorkspaceApplyFault` above. Every
 * branch-content refusal is a `conflict`; the one `internal` today is
 * `serializeTrigger` returning a non-trigger envelope, which is unreachable by
 * construction and would mean our own serializer is wrong.
 */
export class WorkspaceApplyError extends Error {
  readonly fault: WorkspaceApplyFault;

  constructor(fault: WorkspaceApplyFault, message: string) {
    super(message);
    this.name = 'WorkspaceApplyError';
    this.fault = fault;
  }
}

/** The literal (non-`${}`) `call.pipelineVersionId` resourceIds a version's
 * nodes reference — the edges that order the in-batch version mint. */
function literalCallRefs(version: PipelineVersionExport): string[] {
  const refs: string[] = [];
  for (const node of version.nodes) {
    const ref = node.call?.pipelineVersionId;
    if (ref !== undefined && interpolationMode(ref).mode === 'literal') refs.push(ref);
  }
  return refs;
}

/**
 * #1114 (M2) — resolve a RESOURCE-level `resourceId` ref to a concrete DB id, or
 * abort the apply.
 *
 * Deliberately NOT `remapNodeToDb`'s inner `toDbRef`, and the difference is the
 * point rather than an oversight: that one carries a three-way rule (null →
 * unbound, `${}` → preserved verbatim, literal → mapped or refused) because a
 * NODE's ref is a dispatch-time binding. A dataset's `connectionId` is an
 * ADDRESS — non-nullable and never an expression — so it has exactly one arm,
 * and giving it the three-way rule would imply two states it can never be in.
 *
 * `what` is a caller-supplied phrase naming the referring resource, so the
 * refusal says which dataset is broken rather than only which id was missing.
 */
function resourceRefToDb(ref: string, byResourceId: Map<string, string>, what: string): string {
  const resolved = byResourceId.get(ref);
  if (resolved === undefined) {
    throw new WorkspaceApplyError(
      'conflict',
      `${what} "${ref}", which is not on the branch or in the workspace`,
    );
  }
  return resolved;
}

/** Remap ONE node's `resourceId` refs to concrete DB ids (the inverse of
 * serialize's `remapNode`). `${}` dynamic refs are preserved; a `null`
 * connection ref becomes an absent key (the DB `NodeSchema.connectionId` is
 * `optional()`, never `null`); an unresolved literal ref throws. */
function remapNodeToDb(
  node: NodeExport,
  connById: Map<string, string>,
  datasetById: Map<string, string>,
  versionById: Map<string, string>,
): Node {
  // M1 (#1104) — `connectionIds` MUST be destructured out here, not left to ride
  // `rest`: this is the resourceId→dbId boundary, and a pair carried through
  // untouched would land resourceIds in the DB as though they were connection
  // ids — a binding that resolves to nothing at dispatch, written silently.
  // M3 (#1117) — `datasetIds` joins `connectionIds` in being destructured OUT
  // for the same reason: this is the resourceId→dbId boundary, and a pair
  // carried through on `rest` would land resourceIds in the DB as though they
  // were dataset ids — an address that resolves to nothing, written silently.
  // #1144 — `datasetParams` is destructured out too, and re-attached only when
  // the dataset pair survives below: bindings for a dropped pair would make the
  // whole apply refuse at the write gate ("datasetParams need datasetIds").
  const { connectionId, connectionIds, datasetIds, datasetParams, call, ...rest } = node;
  const base = rest as Node;

  /** One ref: `null` → unbound, `${}` → verbatim, literal → mapped or refused.
   * The map is an ARGUMENT rather than a closed-over `connById` (M3, #1117):
   * datasets resolve through their own map on the identical three-way rule, and
   * a second near-identical closure is how the two rules drift apart. #1106 — the
   * dynamic/literal half of the rule is `mapLiteralRef`, shared with the commit
   * and compare directions; only the `null` arm (the DB shape) is local. */
  const toDbRef = (
    ref: string | null,
    byResourceId: Map<string, string>,
    what: string,
  ): string | undefined =>
    ref === null
      ? undefined
      : mapLiteralRef(ref, byResourceId, () => {
          throw new WorkspaceApplyError(
            'conflict',
            `node "${node.id}" references ${what} "${ref}", which is not on the branch or in the workspace`,
          );
        });

  let dbNode: Node;
  const resolvedSingular = toDbRef(connectionId, connById, 'connection');
  dbNode = resolvedSingular === undefined ? base : { ...base, connectionId: resolvedSingular };

  if (connectionIds !== undefined) {
    const source = toDbRef(connectionIds.source, connById, 'source connection');
    const sink = toDbRef(connectionIds.sink, connById, 'sink connection');
    // #1600 OR41 C6c-1a — the optional log end, mapped on the same rule. A
    // `null` (stripped) one drops alone; an absent one stays absent.
    const log =
      connectionIds.log === undefined
        ? undefined
        : toDbRef(connectionIds.log, connById, 'log connection');
    // A half-resolved pair drops WHOLE: `NodeSchema.connectionIds` requires both
    // ends, so keeping one would be unsavable, and inventing the other is the
    // fail-open this codebase refuses. The importer rebinds it.
    if (source !== undefined && sink !== undefined) {
      dbNode = { ...dbNode, connectionIds: { source, sink, ...(log !== undefined && { log }) } };
    }
  }

  // M3 (#1117) — the dataset pair, resolved through the DATASET map. Applied
  // independently of the connection block above rather than as an `else`: the
  // two are orthogonal (a copy binds two stores AND two addresses), so a fork
  // would silently drop one of them. Same drop-whole rule as the connection
  // pair — a half-resolved pair is unsavable and inventing the missing end is
  // the fail-open this codebase refuses.
  //
  // M12 slice 1 (#1220) — the ABSENT sink is decided BEFORE `toDbRef`, and that
  // ordering is the point. `toDbRef` returns `undefined` for both "the ref was
  // null" and "there was no ref", so the `sink !== undefined` test below cannot
  // tell a stripped sink from a source-only node. Branching on the raw field
  // keeps the two apart: a null sink still drops the pair whole (unchanged), an
  // absent one binds `{source}` alone.
  if (datasetIds !== undefined) {
    const rawSink = datasetIds.sink;
    // BOTH ends go through `toDbRef` before EITHER outcome decides anything, and
    // that ordering is load-bearing a second time: `toDbRef` is a VALIDATION as
    // much as a lookup — it THROWS on a dangling literal and merely returns
    // `undefined` on a nulled ref. Resolving the sink only when the source
    // survived would leave a broken sink ref unexamined whenever the source was
    // nulled, silently dropping it instead of refusing the apply. The connection
    // pair above resolves both ends unconditionally for the same reason.
    // #1600 C1q — the SOURCE takes the same absent-before-`toDbRef` rule: an
    // absent source is an inline one (`inlineDatasets`, in `rest`) and keeps
    // the sink, where a null one still drops the pair whole.
    const rawSource = datasetIds.source;
    const source =
      rawSource === undefined ? undefined : toDbRef(rawSource, datasetById, 'source dataset');
    const sink = rawSink === undefined ? undefined : toDbRef(rawSink, datasetById, 'sink dataset');
    const sourceOk = rawSource === undefined || source !== undefined;
    const sinkOk = rawSink === undefined || sink !== undefined;
    if (sourceOk && sinkOk && (source !== undefined || sink !== undefined)) {
      // Only now does absent-vs-null matter, and only for the SHAPE.
      dbNode = {
        ...dbNode,
        datasetIds: {
          ...(source === undefined ? {} : { source }),
          ...(sink === undefined ? {} : { sink }),
        },
      };
    }
  }
  if (datasetParams !== undefined && dbNode.datasetIds !== undefined) {
    dbNode = { ...dbNode, datasetParams };
  }

  if (call) {
    // Not `toDbRef`: the call ref is non-nullable, and its refusal says "call
    // references" so the author can tell it from the node's connection ref.
    const ref = call.pipelineVersionId;
    const pipelineVersionId = mapLiteralRef(ref, versionById, () => {
      throw new WorkspaceApplyError(
        'conflict',
        `node "${node.id}" call references pipeline version "${ref}", which is not on the branch or in the workspace`,
      );
    });
    dbNode = { ...dbNode, call: { ...call, pipelineVersionId } };
  }

  return dbNode;
}

/** A pipeline whose apply will MINT a new immutable version, plus the in-batch
 * call edges that constrain the mint order. */
interface Minter {
  pipelineId: string;
  versionRid: string | null;
  version: PipelineVersionExport;
  callRefs: string[];
  // #3 G6b — the source file's path + git blob sha, captured at classify time so
  // the deferred mint (`mintOrder` loop) can stamp the version's provenance.
  // `blobSha` is `null` only on the DB-snapshot path, which never mints.
  sourceFilePath: string;
  sourceBlobSha: string | null;
}

/**
 * Order the version mints so a pipeline whose call node references ANOTHER
 * co-created pipeline's brand-new version is minted AFTER it —
 * `createPipelineVersion`'s doc validator resolves a callee's nodes from the DB,
 * so the callee must be physically inserted first. Kahn over the in-batch edges
 * (a ref to an already-materialised version needs no edge — it resolves from the
 * seed). Deterministic (file order within each ready set). A cycle among
 * co-created `call_pipeline` chains has no valid order → `WorkspaceApplyError`.
 */
function mintOrder(minters: Minter[]): number[] {
  const ridToIndex = new Map<string, number>();
  minters.forEach((m, i) => {
    if (m.versionRid !== null) ridToIndex.set(m.versionRid, i);
  });
  const deps = minters.map((m, i) => {
    const set = new Set<number>();
    for (const ref of m.callRefs) {
      const j = ridToIndex.get(ref);
      if (j !== undefined && j !== i) set.add(j);
    }
    return set;
  });

  const order: number[] = [];
  const done = new Set<number>();
  while (order.length < minters.length) {
    let progressed = false;
    for (let i = 0; i < minters.length; i++) {
      if (done.has(i)) continue;
      let ready = true;
      for (const d of deps[i]!) {
        if (!done.has(d)) {
          ready = false;
          break;
        }
      }
      if (ready) {
        order.push(i);
        done.add(i);
        progressed = true;
      }
    }
    if (!progressed) {
      throw new WorkspaceApplyError(
        'conflict',
        'workspace-git import has a cyclic call_pipeline dependency among co-created pipelines; the version mint cannot be ordered',
      );
    }
  }
  return order;
}

/**
 * Remap a branch trigger's `pipelineVersionId` to a concrete DB id. A `null`
 * binding stays null; a resourceId is resolved via `versionById` (owner versions
 * ∪ in-batch mints). Anything that does NOT resolve to a real owned version —
 * an UNRESOLVED resourceId, or a hand-crafted `${}` expression — becomes `null`
 * (unbound), NOT a thrown abort like a node ref: a dangling trigger binding is
 * the G7 "absent → disabled" charter, so the apply reconciles it to unbound
 * rather than refusing the whole import (the caller force-disables it).
 *
 * Unlike a NODE's `call.pipelineVersionId` (plain JSON — a `${}` dynamic binding
 * is real and preserved by `remapNodeToDb`), a TRIGGER's `pipelineVersionId` is
 * a FOREIGN KEY to `pipeline_versions.id`, so it is ALWAYS a literal id or null —
 * a dynamic value could never have been stored, and one arriving on a hand-edited
 * branch is invalid, reconciled here to unbound rather than left to FK-crash the
 * insert. (`serializeTrigger`'s `remapRef` still nominally handles `${}` for
 * symmetry with node refs, but a real trigger never carries one.)
 */
function resolveTriggerBinding(
  ref: string | null,
  versionById: Map<string, string>,
): string | null {
  if (ref === null) return null;
  return versionById.get(ref) ?? null; // unresolved id / non-literal → unbound (G7)
}

/** The content form of a STORED DB trigger, in resourceId-space — the baseline
 * the branch's incoming trigger is compared against to decide update vs rename
 * vs no-op. Computed via `serializeTrigger` (the EXACT inverse Commit uses:
 * webhook-secret strip + binding remap), so the two sides can never drift. For a
 * valid stored trigger the binding always resolves in `maps.versionResourceId`,
 * so `serializeTrigger`'s `remapRef` never throws here. */
function dbTriggerContentForm(trigger: Trigger, maps: OwnerRefMaps): string {
  const envelope = serializeTrigger(trigger, maps);
  // 'trigger' by construction — narrow to the trigger export-data type.
  if (envelope.kind !== 'trigger') {
    throw new WorkspaceApplyError(
      // Unreachable by construction — `serializeTrigger` is called with a trigger.
      // Our own serializer misbehaving, not anything on the branch, so `internal`:
      // the operator is told nothing they could act on and the detail goes to the log.
      'internal',
      'serializeTrigger produced a non-trigger envelope',
    );
  }
  return triggerContentForm(envelope.data);
}

/**
 * The resolved DB write shape for one branch trigger — the forced, remapped
 * authoring content shared by the CREATE and UPDATE paths. `binding` is the
 * already-remapped `pipelineVersionId`; `webhook` is resolved by the caller
 * (null on create — no secret to reconstruct; preserved-or-cleared on update).
 * Mode-consistency (`event`/`window` off-mode → null) mirrors `import.ts`; the
 * `windowBindingErrors` refusal is the caller's (it aborts the apply).
 *
 * `connectionsReady` (#3 G8b-3) is the caller-computed readiness of the bound
 * version's connections (irrelevant when unbound — `enabledForReadiness`
 * short-circuits on `hasBinding=false`).
 */
function buildTriggerWriteInput(
  data: TriggerExportData,
  ownerId: string,
  binding: string | null,
  webhook: Trigger['webhook'],
  connectionsReady: boolean,
  // #1408 OR17 — the watch with its connection resolved to a DB id (null when
  // the file has none, or its connection is not in this workspace).
  storageEvent: StorageEventConfig | null,
): NewTrigger {
  return {
    ownerId,
    name: data.name,
    pipelineVersionId: binding,
    params: data.params,
    mode: data.mode,
    schedule: data.schedule,
    recurrence: data.recurrence,
    webhook,
    // #5 S8 — a subscription only makes sense on event-mode; #5 S9 — a window
    // geometry only on tumbling-mode. Force null off-mode (import.ts parity).
    event: data.mode === 'event' ? data.event : null,
    window: data.mode === 'tumbling' ? data.window : null,
    storageEvent: data.mode === 'storage_event' ? storageEvent : null,
    concurrency: data.concurrency,
    runWindows: data.runWindows,
    // #1483 — absent in the file means `pin` (every pre-#1483 trigger file).
    versionBinding: data.versionBinding ?? 'pin',
    // Belt-and-braces: a trigger can be enabled ONLY if bound AND its connections
    // are ready. A NULL binding (authored-null OR an unresolved id) can never be
    // enabled — an unbound trigger must not fire (the P4 scheduler's null-check is
    // the primary guard); a bound-but-unready one imports disabled (#3 G8b-3, spec
    // 120-123 — secrets never travel in git, so a secret-requiring connection
    // lands `needs_secret`). `enabledForReadiness` is the SINGLE definition of
    // this rule, shared with `normalizedTriggerContentForm` so the persisted row
    // and the reconcile content compare can never disagree.
    enabled: enabledForReadiness(binding !== null, connectionsReady, data.enabled),
  };
}

/** The applied `action` for a trigger whose `resourceId` already matches a DB
 * row: a canonical CONTENT edit → `updated`; else a display-name-only change →
 * `renamed`; else `unchanged`. (Triggers have no version to mint and no archive
 * state, so `created`/the pipeline-only `restored` never arise here.) */
/**
 * Gate a fully-resolved trigger write through the STRICT create-path schema, and
 * say WHICH file failed if it does not pass (#1091).
 *
 * `updateTrigger` re-parses through the LENIENT `TriggerSchema`, so it does NOT
 * run the concurrency (`parallel ⇒ max`) or param-binding (`${trigger.*}`-only)
 * WRITE rules the CREATE path gets via `NewTriggerSchema`. Both apply paths are
 * gated here so a corrupt branch is refused symmetrically, never silently
 * laundered. On the create path this is deliberately a SECOND parse —
 * `createTrigger` runs the same schema itself (`repo/triggers.ts`) — because the
 * repo layer knows nothing about branch files and so cannot name one; that parse
 * stays as the repo-level backstop.
 *
 * ## Why this re-throws a `ZodError` rather than a `WorkspaceApplyError`
 *
 * The obvious fix — the one the ticket proposed — is to convert this to the
 * file's own `WorkspaceApplyError`. That would make the operator's experience
 * WORSE, not better, and the reason is worth writing down so it is not
 * "corrected" later: `registerErrorHandler` has no branch for
 * `WorkspaceApplyError`, so it falls to the generic `500 internal_error` whose
 * body carries NO message at all, while a `ZodError` is answered by the handler's
 * first branch as `400 validation_error` WITH the failing paths. Converting would
 * have traded a specific 400 for an opaque 500.
 *
 * So the refusal keeps its shape and gains the attribution it was missing: every
 * issue path is prefixed with the branch file that carried the trigger, which is
 * the thing the operator actually edits. The idiom is `runWindowsForm.ts`'s
 * `labelRowPaths` — rewrite the path to name what is on screen, rather than
 * inventing a second error channel.
 *
 * This gate shares `attributedRefusal` with `attributedTo`, so #1137's
 * server-supplied-field routing applies here too — which matters most here,
 * because `buildTriggerWriteInput` assembles `ownerId`, the remapped
 * `pipelineVersionId`, the DB-preserved `webhook` and the forced `enabled`
 * alongside the branch's authoring content.
 *
 * The wider defect this once deferred — `WorkspaceApplyError` answering as a
 * message-less 500, and `createConnection`/`createPipeline` carrying the same
 * unattributed-`ZodError` hole — was #1110, and is now FIXED (see
 * `WorkspaceApplyFault` and `attributedTo` below). This gate survives that fix
 * rather than folding into it, and the reason is not obvious: `attributedTo`
 * would attribute `createTrigger`'s own parse just as well, but the UPDATE path
 * goes through `updateTrigger`, which validates against the LENIENT stored
 * `TriggerSchema` — only this strict `NewTriggerSchema` pre-gate refuses the
 * corrupt `concurrency` #1091 was filed for. Deleting it reopens that hole.
 *
 * The apply is NOT continued past a bad trigger: it is one transaction, so a
 * refusal leaves the target untouched, and a partial import is not a state this
 * module is allowed to produce. Aborting is the correct behaviour — only the
 * silence about WHICH resource aborted it was wrong.
 */
function gateTriggerWrite(writeInput: NewTrigger, path: string): void {
  const parsed = NewTriggerSchema.safeParse(writeInput);
  if (parsed.success) return;
  throw attributedRefusal(parsed.error, `trigger ${path}`);
}

/**
 * #1137 — the keys on a repo write that THIS MODULE supplies, which the branch
 * file can never name.
 *
 * A `ZodError` rooted at one of these is not an operator mistake, it is our own
 * shape being wrong, and `attributedRefusal` routes it accordingly. Two halves,
 * kept in one set because the predicate does not care which half a key came
 * from, but distinguished here because only one of them is machine-checkable:
 *
 * **Schema-derived** — a field the STORED schema declares and the `New*Schema`
 * write shape omits, so only the repo layer can produce it. Every repo create
 * ends with a read-back `parse` of the assembled row (`connections.ts`,
 * `datasets.ts`, `pipelines.ts`, `pipeline-versions.ts`), and every `update*`
 * re-reads the row through `get*` before merging, so these are genuinely
 * reachable from inside an `attributedTo` closure — not just from its input
 * parse. `SERVER_SUPPLIED_WRITE_KEYS covers every New*Schema omission` in
 * `__tests__/workspace-apply.test.ts` computes this half from the schemas and
 * fails if a new one appears.
 *
 * That test could instead BE the implementation — union the same difference at
 * module load and the set would be correct by construction, with no hand-typed
 * half to drift. It deliberately is not, and the `APPLY_RANK` precedent
 * (hand-typed, pinned by test) is NOT the reason: `APPLY_RANK` encodes an
 * arbitrary ordering policy with no mechanical source to derive from, so it had
 * no choice. This does. The reason is the polarity below. A derived set would
 * silently reclassify a key the day a `New*Schema` stopped declaring it, turning
 * every `ZodError` rooted there from an actionable 400 into an opaque 500 with
 * no diff for anyone to review. `New*Schema` omissions happen for reasons that
 * have nothing to do with this predicate, so "omitted from the write shape" is a
 * good ALARM and a bad AUTHORITY. Hand-typed makes the reclassification a
 * reviewed line; the test makes it impossible to forget. Red CI needing a human
 * is the point here, not a shortcoming.
 *
 * **Input-side** — present in the `New*Schema` (so invisible to that test) but
 * supplied by the apply itself at every call site: `ownerId` (the session's, on
 * all four creates), `secretRef` (hardcoded `null` — secrets never travel in
 * git), `pipelineId` (the DB id of the pipeline just created/matched),
 * `pipelineVersionId` (the remapped binding) and `webhook` (null on create,
 * preserved-or-cleared from the DB row on update — see `buildTriggerWriteInput`).
 * A branch file names none of them.
 *
 * ## What decides membership — one rule, and the surprising case it settles
 *
 * The polarity is: never convert a REACHABLE operator-fixable 400 into an opaque
 * 500. So a key is in this set only if the branch cannot influence it — which is
 * not the same question as whether the branch FILE has a field by that name.
 *
 * `resourceId` looks branch-supplied (G5c preserves the file's id) and is
 * nonetheless IN the set, because a malformed one cannot reach here:
 * `exportResourceId` is `z.string().min(1).nullable()` at the export boundary,
 * `parseWorkspaceFiles` turns any envelope failure into an `unparseable`
 * diagnostic, and `applyWorkspace` refuses the whole import while
 * `diagnostics.length > 0` — before a single write runs. The only way
 * `resourceId` fails at the repo layer is our own minting being wrong.
 *
 * `config`, `params`, `nodes`, `edges`, `name`, `kind`, `schedule` and the rest
 * of the authoring surface are OUT, obviously — and so is anything mixed. If a
 * key is partly branch-derived, it stays out and keeps its 400.
 */
export const SERVER_SUPPLIED_WRITE_KEYS: ReadonlySet<string> = new Set([
  // Schema-derived (see the totality test).
  'id',
  'resourceId',
  'version',
  'createdAt',
  'updatedAt',
  'archived',
  'enabled',
  'secretStatus',
  'sourceCommit',
  'sourceBranch',
  'sourceFilePath',
  'sourceBlobSha',
  // F10 local audit facts: a git/import mint has no authenticated principal
  // or operator note, so apply supplies their null values.
  'authorId',
  'changeNote',
  // Input-side.
  'ownerId',
  'secretRef',
  'pipelineId',
  'pipelineVersionId',
  'webhook',
]);

/**
 * #1110 / #1137 — the error to THROW for one refused repo write: either the
 * `ZodError` re-pathed to name the branch FILE that carried the resource, or —
 * when the failure is ours and not the operator's — a `WorkspaceApplyError`
 * whose `internal` fault takes it out of the 400 channel entirely.
 *
 * ## The attribution half (#1110)
 *
 * Extracted from `gateTriggerWrite` (which keeps its distinct job — see its
 * docblock — and delegates the re-pathing here) so the one prefix format is
 * written once. The idiom is `runWindowsForm.ts`'s `labelRowPaths`: rewrite the
 * path to name what the operator is looking at, rather than inventing a second
 * error channel beside the `400 validation_error` the handler already answers.
 *
 * ## The fault half (#1137)
 *
 * Re-pathing was applied to EVERY `ZodError`, including one rooted at a field
 * the branch never names (`SERVER_SUPPLIED_WRITE_KEYS`). The operator was then
 * told `400 validation_error: connection connections/c.json.ownerId` — go fix a
 * file that is fine — for a defect that is entirely the server's. That is the
 * exact confusion `WorkspaceApplyFault` was introduced to prevent on the OTHER
 * refusal channel; this one simply had no equivalent.
 *
 * `internal` is answered by `registerErrorHandler`'s fallthrough as a `500
 * internal_error` carrying the fixed string `'An unexpected error occurred.'` —
 * the key and the label reach `request.log.error` and nothing else, which is the
 * right disclosure for a server bug. Apply semantics are unchanged either way: a
 * `WorkspaceApplyError` aborts the same enclosing transaction a `ZodError`
 * aborts, and nothing between here and the route catches either.
 *
 * **ANY server-rooted issue makes the WHOLE error internal**, deliberately. A
 * genuine invariant break should not be dressed as a 400 because some other
 * issue in the same parse happened to be actionable — and the actionable ones
 * are still in the logged message. The cost is stated rather than discovered
 * later: one stray server-rooted issue suppresses a real branch-rooted 400 in
 * the same error, and the operator sees the opaque 500 until the server bug is
 * fixed. That is the correct polarity — a wrong 400 sends them editing a
 * correct file.
 *
 * Both callers get this: `attributedTo` (the repo-write wrapper) and
 * `gateTriggerWrite`. Triggers are where the defect originated (#1091), so
 * fixing only the wrapper would have left half of it standing.
 *
 * ## An issue with NO root segment stays in the 400 channel, on purpose
 *
 * Zod reports `path: []` for a whole-object failure — a root `.refine()`, or
 * `unrecognized_keys` on a root-`.strict()` object. `path[0]` is then
 * `undefined`, the discriminator does not match, and the issue is re-pathed as
 * branch-derived. That is the deliberate default, not an oversight, and the
 * polarity rule is why: a root-level rule on a write schema is a CROSS-FIELD
 * rule over authoring content (the shape `ConcurrencyWriteSchema`'s
 * `parallel ⇒ max` would take if it were written at the root), so the operator
 * is the one who can fix it. Failing closed here would convert exactly the class
 * of error this module works hardest to make actionable into an opaque 500.
 *
 * It is also unreachable today, which is worth stating so the next reader does
 * not go looking: none of the five write schemas is root-`.strict()` or carries
 * a root `.refine()`/`.superRefine()`. The refinements that DO exist
 * (`ConcurrencyWriteSchema`, `RunWindowWriteSchema`, `TriggerParamsWriteSchema`)
 * sit on nested field schemas and set explicit paths, so within the parent every
 * issue is rooted at a branch-authored key. A numeric root is unreachable for
 * the same reason — all five roots are `z.object`, never a top-level array.
 */
function attributedRefusal(error: ZodError, label: string): ZodError | WorkspaceApplyError {
  const serverRooted = [
    ...new Set(
      error.issues
        .map((issue) => issue.path[0])
        .filter((root): root is string => typeof root === 'string')
        .filter((root) => SERVER_SUPPLIED_WRITE_KEYS.has(root)),
    ),
  ].sort();
  if (serverRooted.length > 0) {
    return new WorkspaceApplyError(
      'internal',
      `${label}: the repo write was refused on server-supplied field(s) ${serverRooted.join(', ')} — ` +
        `this is a server defect, not a fault in the committed file. Full issues: ` +
        formatZodIssues(error.issues),
    );
  }
  return new ZodError(error.issues.map((issue) => ({ ...issue, path: [label, ...issue.path] })));
}

/**
 * #1110 — run one branch file's repo write, attributing any `ZodError` it throws
 * to that file.
 *
 * `createConnection`/`createDataset`/`createPipeline`/`createPipelineVersion` and
 * their `update*` twins all `.parse(...)` internally and throw a bare `ZodError`
 * whose issue paths name a schema field and nothing else. (The wrapper is generic
 * over all of them; the tests pin one CREATE path per resource plus one UPDATE
 * path, which is what distinguishes the two predicates — see below.) Inside an apply of N branch files that is
 * unactionable: the operator is told `config.baseUrl: Required` with no way to
 * know which of their committed files is wrong. This wraps the CALL rather than
 * pre-gating it, because the UPDATE paths validate a MERGED row through the full
 * stored schema (`ConnectionSchema.parse({ ...existing, ...patch })`) — a
 * pre-gate on `New*Schema.partial()` would not be the same predicate, so it could
 * pass while the repo still threw unattributed.
 *
 * Exported for test only — the `APPLY_RANK`/`APPLY_ORDER` precedent in this same
 * module. #1137's routing is unreachable from branch content by construction, so
 * the seam has to be driven directly; the wrapper rather than the inner
 * `attributedRefusal` because the `instanceof ZodError` guard is part of what
 * needs pinning.
 *
 * Deliberately per-call-site and not an ambient "file currently being applied"
 * variable read by one outer catch: the version mint runs in `mintOrder`
 * (call-dependency) order, not file order, so an ambient marker would be stale by
 * the time `createPipelineVersion` throws and would name the wrong file.
 *
 * Only `ZodError` is re-thrown re-pathed. Everything else — `WorkspaceApplyError`,
 * `InvalidPipelineDocError` (which carries its own attribution) — passes through
 * untouched.
 *
 * The LIMIT this once carried is now CLOSED (#1137). `label` says which branch
 * file was being applied, not that the offending field came off it — so a
 * `ZodError` rooted at a field the branch never names used to be re-pathed as if
 * the operator's file were at fault. `attributedRefusal` now routes those to an
 * `internal` fault instead; see `SERVER_SUPPLIED_WRITE_KEYS` for which fields
 * those are and why two of them are deliberately excluded.
 *
 * Worth knowing while reading that set: the reachable surface is WIDER than the
 * write object passed in here, and for a reason that is easy to miss. It is not
 * that `{ ...existing, ...patch }` could carry a corrupt DB field — `existing`
 * came from `getConnection`/`getDataset`/`getPipeline`, which already parsed the
 * row through the identical schema, so those arms are dead. It is that the repo
 * calls run INSIDE this closure: every create ends with a read-back
 * `parse(assembledRow)` and every update re-reads via `get*` first, so the FULL
 * stored schema is exercised here, not just the `New*Schema` write shape.
 */
export function attributedTo<T>(label: string, write: () => T): T {
  try {
    return write();
  } catch (err) {
    if (err instanceof ZodError) throw attributedRefusal(err, label);
    throw err;
  }
}

function triggerAction(contentChanged: boolean, nameChanged: boolean): WorkspaceGitAppliedAction {
  if (contentChanged) return 'updated';
  if (nameChanged) return 'renamed';
  return 'unchanged';
}

/**
 * `${trigger.windowStart/End}` param bindings are tumbling-ONLY (the route's
 * `assertWindowBindingsConsistent`, which the collab-branch write path bypasses).
 * A hand-edited non-tumbling trigger carrying them would create/patch a row whose
 * every subsequent PATCH 400s on the cross-field rule — so REFUSE the whole apply
 * (import.ts:165-173 parity), never persist it. Params are user content, so
 * (unlike `event`/`window`) they cannot be surgically forced consistent.
 */
function assertTriggerWindowBindingsConsistent(data: TriggerExportData, label: string): void {
  if (data.mode === 'tumbling') return;
  const offending = windowBindingErrors(data.params);
  if (offending.length > 0) {
    throw new WorkspaceApplyError(
      'conflict',
      `trigger "${label}" binds \${trigger.windowStart/End} on a '${data.mode}' trigger — ` +
        `window-field bindings are only valid on 'tumbling': ${offending.join('; ')}`,
    );
  }
}

/**
 * #1112 (M2, data-movement spec §2.3) — the ORDER the apply phases run in, as a
 * `Record<ResourceKind, number>` rather than a hand-written tuple.
 *
 * The order is load-bearing, not cosmetic. Connections are leaves and must exist
 * before a pipeline version's nodes remap their connection refs onto DB ids;
 * pipeline versions must be MINTED before a trigger can bind to a co-created
 * one (#3 G5c-2 #670). Getting it wrong does not fail loudly — it strands refs.
 *
 * A rank map is used instead of an ordered `readonly ResourceKind[]` tuple for
 * one reason: TypeScript does not require a tuple to contain every member of a
 * union, so a tuple would let a new kind be forgotten HERE even while the
 * `appliers` record forced a handler for it. A `Record` cannot. The cost is that
 * the compiler cannot catch two kinds sharing a rank (a hand-typed number), so
 * `APPLY_ORDER`'s totality and injectivity are pinned by test.
 *
 * #1114 (M2 slice 2) did exactly that: `dataset` is INSERTED between connections
 * and pipelines, by renumbering here rather than editing a list somewhere else.
 * A dataset names the connection it lives in, so it needs `connById` populated;
 * a copy node will name the dataset (M3), so datasets must exist before the
 * pipeline phase remaps node refs.
 *
 * #844 GL6 inserted `global-param` before pipelines the same way (spec GL-D6):
 * minting a pulled pipeline version runs the save gate, which types each
 * `${global.x}` against the owner's STORED globals, so a pulled global must be
 * written before the version that reads it.
 */
export const APPLY_RANK: Record<ResourceKind, number> = {
  connection: 0,
  dataset: 1,
  'global-param': 2,
  pipeline: 3,
  trigger: 4,
};

/** The apply phases in `APPLY_RANK` order — every `ResourceKind`, exactly once. */
export const APPLY_ORDER: readonly ResourceKind[] = [...RESOURCE_KINDS].sort(
  (a, b) => APPLY_RANK[a] - APPLY_RANK[b],
);

export function applyWorkspace(
  db: Db,
  ownerId: string,
  incoming: ParsedWorkspace,
  head: string | null,
  // #3 G6b — the collaboration branch the import came from; stamped (with `head`
  // and each file's path/blob-sha) as git provenance on every version this apply
  // MINTS, so "what is running, and where from?" is answerable and G6c's CAS
  // Publish can promote only a version whose source commit/blob is known.
  branch: string | null,
): WorkspaceGitApplyResult {
  // Fail-closed on a corrupt branch: refuse the whole import (nothing written).
  if (incoming.diagnostics.length > 0) {
    return {
      head,
      refused: true,
      applied: [],
      deferred: [],
      archived: [],
      diagnostics: incoming.diagnostics,
    };
  }

  return db.transaction(() => {
    // The DB working copy run through the IDENTICAL serialize+parse path the
    // branch files took, so both sides of every content diff get the same
    // volatile treatment (and archived pipelines are omitted, #666) — this is
    // the classifier's baseline too.
    //
    // #1043 — TOLERANT, and DELIBERATELY not a refusal, which is the opposite
    // call to the corrupt-branch refusal above. That refusal exists to stop a
    // DESTRUCTIVE act: an incomplete branch snapshot would read a pipeline's
    // file as absent and ARCHIVE it. A DB-side gap cannot do that. This snapshot
    // is read for the connection content forms just below (connections carry no
    // refs, so it is complete for them), for the DATASET content forms (where it
    // is NOT complete — see below), and for `plan.archive` — so an offender's
    // absence can only make the apply archive LESS, never more.
    //
    // #1114 — datasets are the exception to "complete", and the dataset phase is
    // written for it: a dataset whose store connection was hard-deleted cannot
    // have its ref remapped, so `serializeWorkspaceTolerant` DROPS it and its
    // content form is missing here. That reads as `contentChanged` (the
    // `dbForm === undefined ||` arm), so such a dataset re-applies from the
    // branch every time instead of being mistaken for absent — which is also why
    // the dataset phase resolves the existing row with `getDatasetByResourceId`
    // rather than trusting this snapshot. The pipeline loop reads real DB rows via `getPipelineByResourceId`
    // and compares through #1018's ref-tolerant `compareStoredVersion`, so an
    // offender IS still applied from the branch's own file.
    //
    // That last point is why refusing would be actively harmful rather than
    // merely cautious: importing a branch version that re-points the node is one
    // of the two ways out of this state, so a refusal would block the repair.
    const serialized = serializeWorkspaceTolerant(db, ownerId);
    const dbSnapshot = parseWorkspaceFiles(serialized.files);
    const dbConnFormByRid = new Map<string, string>();
    for (const c of dbSnapshot.connections) {
      if (c.resourceId !== null) dbConnFormByRid.set(c.resourceId, connectionContentForm(c.data));
    }
    const dbDatasetFormByRid = new Map<string, string>();
    for (const d of dbSnapshot.datasets) {
      if (d.resourceId !== null) dbDatasetFormByRid.set(d.resourceId, datasetContentForm(d.data));
    }
    // #3 G7 — the resolution domain for the plan's incoming-trigger normalization
    // (all owned versions incl. archived). The apply does NOT consume the plan's
    // trigger dispositions (the trigger loop recomputes against the real DB row
    // via `getTriggerByResourceId`), so this only keeps the plan internally
    // consistent with the preview route.
    const plan = classifyWorkspace(dbSnapshot, incoming, listVersionResourceIds(db, ownerId));

    // A version `resourceId` is globally unique by construction, but
    // `parseWorkspaceFiles` only dedupes top-level pipeline/connection/trigger
    // ids, not nested version ids — so a hand-crafted branch could put the SAME
    // version resourceId in two different pipeline files. Both would mint under
    // distinct `pipeline_id`s (the version UNIQUE index is `(pipeline_id,
    // resource_id)`, not global) and the second would silently overwrite
    // `versionById`, mis-wiring a `call_pipeline` ref to the wrong pipeline's
    // version. Fail closed up front (before any write), the same posture the
    // per-pipeline guards take against a collision with an EXISTING DB version.
    const seenIncomingVersionRids = new Set<string>();
    for (const inc of incoming.pipelines) {
      const rid = latestVersion(inc)?.resourceId;
      if (rid == null) continue;
      if (seenIncomingVersionRids.has(rid)) {
        throw new WorkspaceApplyError(
          'conflict',
          `branch reuses version resourceId "${rid}" across two pipelines — version ids are unique per resource`,
        );
      }
      seenIncomingVersionRids.add(rid);
    }

    const applied: WorkspaceGitAppliedResource[] = [];
    // #844 GL6 — branch globals the global phase skipped (a type conflict).
    const globalParamConflicts: WorkspaceParseDiagnostic[] = [];

    // --- Connections (leaf: they reference nothing) ---
    // `connById` (resourceId → DB id) resolves node connection refs on the way
    // IN; `connRidByDbId` (the inverse) is used to compute a stored version's
    // content form in resourceId-space for the change decision below.
    const connById = new Map<string, string>();
    const connRidByDbId = new Map<string, string>();
    for (const c of listConnections(db, ownerId)) {
      connById.set(c.resourceId, c.id);
      connRidByDbId.set(c.id, c.resourceId);
    }
    // #3 G8b-3 — the DB ids of connections this import CREATED or UPDATED, for the
    // reverse-gate sweep after the trigger loop: any that ended unready disables
    // its pre-existing DB (non-branch) dependent enabled triggers (mirroring the
    // G8b-2 connection-route reverse gate). An `unchanged`/`renamed` connection is
    // not collected — its readiness cannot have changed, so it can strand nothing.
    const touchedConnectionIds = new Set<string>();

    // --- Datasets ---
    // M3 (#1117) — `datasetById` (resourceId → DB id) resolves a node's dataset
    // refs on the way IN; `datasetRidByDbId` (the inverse) puts a stored
    // version's dataset refs into resourceId-space for the change decision.
    //
    // SEEDED FROM THE DB up front, exactly as `connById` is, and not merely from
    // what the dataset phase creates. A branch pipeline may reference a dataset
    // that already exists in this workspace and is not on the branch (a
    // partial-branch pull, or a dataset authored locally); resolving only
    // branch-created rows would throw `WorkspaceApplyError` and refuse the whole
    // atomic import for a ref that resolves perfectly well. The phase then ADDS
    // the rows it creates, so a co-arriving dataset resolves too — the ordering
    // `APPLY_RANK` exists to guarantee.
    const datasetById = new Map<string, string>();
    const datasetRidByDbId = new Map<string, string>();
    for (const d of listDatasets(db, ownerId)) {
      datasetById.set(d.resourceId, d.id);
      datasetRidByDbId.set(d.id, d.resourceId);
    }

    // --- Pipelines ---
    // Seed the version map with EVERY owned version (incl. archived pipelines'
    // versions — a call ref to an archived pipeline's still-present version must
    // resolve). `existingVersionRids` is the skip-mint guard: an incoming version
    // already materialised (a restore that preserved it, or a DB-ahead re-pull)
    // is a no-op, never a UNIQUE-index collision.
    const versionById = new Map<string, string>();
    const versionRidByDbId = new Map<string, string>();
    const existingVersionRids = new Set<string>();
    // #963 — the stored row that OWNS each version resourceId. The immutability
    // guard below has to compare the branch's version doc against the row its own
    // id names; comparing against the pipeline's HEAD instead is what made the
    // ordinary "commit, keep authoring, then pull" loop look like tampering. The
    // rows are already materialised by the loop, so this map costs no extra query,
    // and the content form is computed LAZILY at the one site that needs it rather
    // than for every owned version on every import.
    const versionRowByRid = new Map<string, PipelineVersion>();
    for (const pipeline of listPipelines(db, ownerId)) {
      for (const v of listPipelineVersions(db, pipeline.id)) {
        versionById.set(v.resourceId, v.id);
        versionRidByDbId.set(v.id, v.resourceId);
        existingVersionRids.add(v.resourceId);
        versionRowByRid.set(v.resourceId, v);
      }
    }

    const minters: Minter[] = [];

    // The reverse maps (DB id → resourceId) are the exact `OwnerRefMaps`
    // `serializeTrigger` needs to render a stored trigger's DB-side content form.
    const dbRefMaps: OwnerRefMaps = {
      versionResourceId: versionRidByDbId,
      connectionResourceId: connRidByDbId,
      datasetResourceId: datasetRidByDbId,
    };
    // #3 G8b-3 — readiness of a resolved binding's connections (the git-import
    // FORWARD twin of the enable-time gate). `unreadyConnectionsForVersion`
    // mirrors the executor DISPATCH gate, so import / enable / dispatch can never
    // disagree on what "ready" means. An unbound trigger is vacuously not-ready
    // (the `enabledForReadiness` fold short-circuits on it anyway).
    const connectionsReadyForBinding = (binding: string | null): boolean =>
      binding !== null && unreadyConnectionsForVersion(db, ownerId, binding).length === 0;

    // #1408 OR17 — a branch trigger's storage watch names its connection by
    // resourceId. Resolved to the local DB id; a watch whose connection is not
    // here (or cannot be watched) is dropped, as a dangling binding is unbound,
    // and the trigger lands disabled. `data` is the branch content with that
    // drop applied, so the update compare reads what the apply would persist
    // and a dropped watch does not re-classify as `update` on every pull.
    const resolveWatch = (
      data: TriggerExportData,
    ): { data: TriggerExportData; storageEvent: StorageEventConfig | null; ready: boolean } => {
      if (data.mode !== 'storage_event') return { data, storageEvent: null, ready: true };
      const watch = data.storageEvent ?? null;
      const id = watch === null ? undefined : connById.get(watch.connectionId);
      const connection = id === undefined ? null : getConnection(db, id);
      if (
        watch === null ||
        connection === null ||
        !(STORAGE_EVENT_CONNECTION_KINDS as readonly ConnectionKind[]).includes(connection.kind)
      ) {
        return { data: { ...data, storageEvent: null }, storageEvent: null, ready: false };
      }
      return {
        data,
        storageEvent: { ...watch, connectionId: connection.id },
        ready: connectionNotReadyReason(connection) === null,
      };
    };

    // #1112 (M2, data-movement spec §2.3) — the three apply PHASES, one per
    // resource kind, behind an EXHAUSTIVE `Record<ResourceKind, …>`. This is the
    // fourth of the five sites the spec measured as failing SILENTLY: a kind
    // missing from a spelled-out sequence of loops compiles clean and is then
    // simply NEVER APPLIED — a pull reports success having written nothing of
    // that kind, which is the worst possible shape for an import.
    //
    // Every map the phases share is seeded ABOVE, from DB reads, so the phases
    // close over one scope rather than threading five maps through three
    // signatures. Hoisting the version seed above the connection phase is
    // behaviour-identical: it reads pipelines and versions, and the connection
    // phase writes only connections.
    const applyConnections = (): void => {
      for (const inc of incoming.connections) {
        const data = inc.data;
        const existing =
          inc.resourceId === null ? null : getConnectionByResourceId(db, ownerId, inc.resourceId);
        const patch = {
          name: data.name,
          kind: data.kind,
          config: data.config,
          parameters: data.parameters,
          // #1477 — the file is authoritative: an absent key is a file with
          // none (it is written without the key when empty), so it CLEARS a
          // value this workspace holds rather than leaving it in place.
          description: data.description ?? '',
          annotations: data.annotations ?? [],
        };
        if (existing === null) {
          // secretRef is NEVER imported (secrets never in git) — a fresh
          // connection starts with none; `requiresSecret` is G8's readiness gate.
          const created = attributedTo(`connection ${inc.path}`, () =>
            createConnection(
              db,
              { ...patch, ownerId, secretRef: null },
              inc.resourceId !== null ? { resourceId: inc.resourceId } : undefined,
            ),
          );
          connById.set(created.resourceId, created.id);
          touchedConnectionIds.add(created.id);
          applied.push({
            path: inc.path,
            kind: 'connection',
            resourceId: created.resourceId,
            action: 'created',
            versionMinted: false, // connections have no versions
            versionContentUnverified: false, // ...so no version content to judge
          });
          continue;
        }

        const dbForm = inc.resourceId !== null ? dbConnFormByRid.get(inc.resourceId) : undefined;
        const contentChanged = dbForm === undefined || connectionContentForm(data) !== dbForm;
        const nameChanged = data.name !== existing.name;
        let action: WorkspaceGitAppliedAction = 'unchanged';
        if (contentChanged) {
          attributedTo(`connection ${inc.path}`, () => updateConnection(db, existing.id, patch));
          touchedConnectionIds.add(existing.id);
          action = 'updated';
        } else if (nameChanged) {
          attributedTo(`connection ${inc.path}`, () =>
            updateConnection(db, existing.id, { name: data.name }),
          );
          action = 'renamed';
        }
        connById.set(existing.resourceId, existing.id);
        applied.push({
          path: inc.path,
          kind: 'connection',
          resourceId: existing.resourceId,
          action,
          versionMinted: false, // connections have no versions
          versionContentUnverified: false, // ...so no version content to judge
        });
      }
    };

    /**
     * #1114 (M2) — the dataset phase. Runs AFTER connections (see `APPLY_RANK`)
     * because a dataset's `connectionId` arrives as a stable `resourceId` and is
     * resolved through `connById`, which the connection phase populates for
     * every connection it created OR matched.
     *
     * The DB side is read with `getDatasetByResourceId` rather than from the
     * serialized snapshot, which is the PIPELINE pattern and not the connection
     * one. The difference matters: the snapshot is built by
     * `serializeWorkspaceTolerant`, which DROPS any dataset whose store
     * connection was hard-deleted (it cannot remap the ref). Trusting the snapshot would therefore make such a dataset
     * look absent and be re-created as a duplicate. The connection phase can take
     * the shortcut only because connections hold no refs and so are never dropped.
     */
    const applyDatasets = (): void => {
      for (const inc of incoming.datasets) {
        const data = inc.data;
        const existing =
          inc.resourceId === null ? null : getDatasetByResourceId(db, ownerId, inc.resourceId);

        // The inverse of `serializeDataset`'s remap. An unresolvable store is a
        // broken/incomplete branch and aborts the whole atomic apply — the same
        // fail-closed posture as a node's unresolvable connection ref, rather
        // than writing a dataset that points at nothing.
        const connectionId = resourceRefToDb(
          data.connectionId,
          connById,
          `dataset "${data.name}" lives in connection`,
        );

        const patch = {
          name: data.name,
          connectionId,
          kind: data.kind,
          config: data.config,
          columns: data.columns,
          parameters: data.parameters,
        };

        if (existing === null) {
          const created = attributedTo(`dataset ${inc.path}`, () =>
            createDataset(
              db,
              { ...patch, ownerId },
              inc.resourceId !== null ? { resourceId: inc.resourceId } : undefined,
            ),
          );
          // M3 (#1117) — a pipeline node in the SAME apply may address this
          // dataset, and the pipeline phase runs after this one (`APPLY_RANK`).
          datasetById.set(created.resourceId, created.id);
          datasetRidByDbId.set(created.id, created.resourceId);
          applied.push({
            path: inc.path,
            kind: 'dataset',
            resourceId: created.resourceId,
            action: 'created',
            versionMinted: false, // datasets have no versions
            versionContentUnverified: false, // ...so no version content to judge
          });
          continue;
        }

        const dbForm = inc.resourceId !== null ? dbDatasetFormByRid.get(inc.resourceId) : undefined;
        const contentChanged = dbForm === undefined || datasetContentForm(data) !== dbForm;
        const nameChanged = data.name !== existing.name;
        let action: WorkspaceGitAppliedAction = 'unchanged';
        if (contentChanged) {
          attributedTo(`dataset ${inc.path}`, () => updateDataset(db, existing.id, patch));
          action = 'updated';
        } else if (nameChanged) {
          attributedTo(`dataset ${inc.path}`, () =>
            updateDataset(db, existing.id, { name: data.name }),
          );
          action = 'renamed';
        }
        applied.push({
          path: inc.path,
          kind: 'dataset',
          resourceId: existing.resourceId,
          action,
          versionMinted: false, // datasets have no versions
          versionContentUnverified: false, // ...so no version content to judge
        });
      }
    };

    /**
     * #844 GL6 — the global-parameter phase (spec GL-D6), before pipelines (see
     * `APPLY_RANK`).
     *
     * Matched by case-folded name against the stored rows. A
     * write goes through the same boundary schemas as `POST`/`PATCH
     * /api/global-params`, so a hand-edited file meets the rules a request
     * would; a refusal is attributed to the file and refuses the whole atomic
     * apply. Two cases are NOT written:
     *  - a branch global whose type differs from the stored one: skipped and
     *    reported (`globalParamConflict`, the preview's rule too);
     *  - a stored global the branch lacks: this loop visits only the branch's
     *    files, so it is never deleted. The DB is the runtime source of truth,
     *    and deleting live configuration would fail the next run of every
     *    version that reads it.
     * A matched name that differs only in case keeps the stored spelling: a name
     * is immutable, and the value and description are what a pull writes.
     */
    const applyGlobalParams = (): void => {
      // A stored row whose name breaks today's rule (a pre-GL3 `__proto__`) is
      // left out, as the serialized snapshot the PREVIEW reads leaves it out, so
      // the two agree that no such global exists. A branch file of that name is
      // then a create, which the name rule refuses.
      const existingByRid = new Map(
        listOwnerGlobalParams(db, ownerId)
          .filter((g) => globalParamNameDefect(g.name) === null)
          .map((g) => [globalParamResourceId(g.name), g]),
      );
      for (const inc of incoming.globalParams) {
        const data = inc.data;
        const label = `global parameter ${inc.path}`;
        const existing = existingByRid.get(inc.resourceId);
        if (existing === undefined) {
          attributedTo(label, () =>
            createGlobalParam(db, { ...GlobalParamCreateBodySchema.parse(data), ownerId }),
          );
          applied.push({
            path: inc.path,
            kind: 'global-param',
            resourceId: inc.resourceId,
            action: 'created',
            versionMinted: false, // globals have no versions
            versionContentUnverified: false, // ...so no version content to judge
          });
          continue;
        }

        const conflict = globalParamConflict(inc.path, data, existing);
        if (conflict !== null) {
          globalParamConflicts.push(conflict);
          continue;
        }

        const dbForm = globalParamContentForm(GlobalParamExportDataSchema.parse(existing));
        let action: WorkspaceGitAppliedAction = 'unchanged';
        if (globalParamContentForm(data) !== dbForm) {
          attributedTo(label, () => {
            const patch = GlobalParamPatchBodySchema.parse({
              value: data.value,
              description: data.description,
            });
            GlobalParamValueSchema.parse({ type: existing.type, value: data.value });
            updateGlobalParam(db, existing.id, patch);
          });
          action = 'updated';
        }
        applied.push({
          path: inc.path,
          kind: 'global-param',
          resourceId: inc.resourceId,
          action,
          versionMinted: false, // globals have no versions
          versionContentUnverified: false, // ...so no version content to judge
        });
      }
    };

    const applyPipelines = (): void => {
      for (const inc of incoming.pipelines) {
        const row = inc.data.pipeline;
        const version = latestVersion(inc);
        const versionRid = version?.resourceId ?? null;
        // The version doc already materialised under this owner (a restore that
        // preserved it, or a re-pull of what we already have) — an immutable
        // version is never re-minted (skip guard) and never collides on the
        // `(pipeline_id, resource_id)` UNIQUE index.
        const alreadyMaterialised = versionRid !== null && existingVersionRids.has(versionRid);
        const existing =
          inc.resourceId === null ? null : getPipelineByResourceId(db, ownerId, inc.resourceId);

        let pipelineId: string;
        let resourceId: string;
        let action: WorkspaceGitAppliedAction;
        // Whether THIS pipeline queues a version mint — derived ONCE here (every
        // branch below sets it) so the reported `action` can never disagree with
        // what is actually written.
        let willMint: boolean;
        // #1018 — whether the version comparison below had to EXCUSE any ref it
        // could not express in resourceId-space. Declared beside `willMint` and for
        // the same reason: it is reported on the applied entry, so it must be one
        // variable rather than one per branch.
        let versionContentUnverified = false;

        if (existing === null) {
          // A brand-new pipeline claiming a version `resourceId` that already
          // exists (under ANY of the owner's pipelines) is a contradiction —
          // version ids are globally unique by construction, so this is a corrupt
          // / hand-crafted branch. Fail closed, symmetric to the existing-pipeline
          // path below (#473): never create a version-less shell + report
          // `created` while silently dropping the version.
          if (version !== undefined && alreadyMaterialised) {
            throw new WorkspaceApplyError(
              'conflict',
              `new pipeline "${inc.resourceId ?? '(pre-G1)'}" branch version "${versionRid}" reuses an existing immutable version id — version ids are unique per resource`,
            );
          }
          const created = attributedTo(`pipeline ${inc.path}`, () =>
            createPipeline(
              db,
              { ownerId, name: row.name, concurrency: row.concurrency, folder: row.folder ?? null },
              inc.resourceId !== null ? { resourceId: inc.resourceId } : undefined,
            ),
          );
          pipelineId = created.id;
          resourceId = created.resourceId;
          action = 'created';
          willMint = version !== undefined;
        } else {
          pipelineId = existing.id;
          resourceId = existing.resourceId;
          const rowPatch: { name?: string; concurrency?: number | null; folder?: string | null } =
            {};
          if (row.name !== existing.name) rowPatch.name = row.name;
          if (row.concurrency !== existing.concurrency) rowPatch.concurrency = row.concurrency;
          // #1380 — a file with no `folder` key is a top-level pipeline.
          if ((row.folder ?? null) !== existing.folder) rowPatch.folder = row.folder ?? null;
          if (Object.keys(rowPatch).length > 0) {
            attributedTo(`pipeline ${inc.path}`, () => updatePipeline(db, existing.id, rowPatch));
          }

          // Whether the branch's latest version doc differs from the pipeline's
          // ACTUAL latest DB version — which survives archive — compared in
          // resourceId-space via the reverse maps. Decided UNIFORMLY for a live OR
          // an archived (restore) pipeline. This drives the MINT; it deliberately
          // does NOT decide legality, which is the guard below's job.
          //
          // #1018 — deliberately NOT put through `compareStoredVersion`'s masking,
          // and the asymmetry is a decision rather than an oversight. This
          // comparison DOES drive a write, and masking it could fold a real
          // difference away and silently skip a mint; erring toward minting is the
          // fail-safe direction. The cost is named rather than left silent: an
          // ARCHIVED pipeline whose head references a deleted connection (archived
          // rows are omitted from `serializeWorkspace`, so they are not covered by
          // its throw) can read `versionChanged` spuriously true and mint a
          // redundant version. A redundant immutable version is additive and
          // harmless; a dropped one is not.
          const dbLatest = getLatestPipelineVersion(db, existing.id);
          const dbLatestForm = dbLatest ? dbVersionForm(dbLatest, dbRefMaps) : undefined;
          const versionChanged =
            version !== undefined &&
            (dbLatestForm === undefined || pipelineVersionContentForm(version) !== dbLatestForm);

          // #963 — a branch version that reuses an EXISTING immutable version
          // `resourceId` is judged against the ROW THAT ID NAMES, never against the
          // pipeline's head. Immutable rows cannot be edited in place, so the only
          // legal reuse is a byte-identical re-pull of the row itself; anything else
          // is a hand-edit that kept the id, or an id belonging to another pipeline.
          // Fail closed on both (#473 — never silently skip a real edit), for
          // archived and live alike.
          //
          // The predicate is deliberately NOT conditioned on `versionChanged`. That
          // conjunct used to gate the whole guard, which left a hole: a branch file
          // claiming ANOTHER pipeline's version id, with content that happens to
          // match this pipeline's head, never reached the check at all — and the
          // content form scrubs `resourceId`/`version`, so "same content, different
          // owner" is reachable rather than theoretical.
          let superseded = false;
          if (version !== undefined && versionRid !== null && existingVersionRids.has(versionRid)) {
            const owner = versionRowByRid.get(versionRid);
            if (owner === undefined || owner.pipelineId !== existing.id) {
              throw new WorkspaceApplyError(
                'conflict',
                `pipeline "${existing.resourceId}" branch version "${versionRid}" reuses a version id owned by a different pipeline — version ids are unique per resource`,
              );
            }
            // #1018 — masked comparison. A stored version is immutable, so a ref it
            // holds can outlive what it names (a connection is hard-deleted with no
            // FK to stop it). Such a ref cannot be put in resourceId-space, so the
            // branch and the row differ THERE for a reason that is not an edit.
            // `compareStoredVersion` excuses exactly those fields and judges every
            // other one, so the refusal below still fires on a real hand-edit
            // anywhere else in the same doc — what it no longer does is accuse the
            // operator of tampering because they deleted a connection, which wedged
            // every future pull of the branch with nothing they could act on.
            const comparison = compareStoredVersion(owner, version, dbRefMaps);
            if (!comparison.identical) {
              throw new WorkspaceApplyError(
                'conflict',
                `pipeline "${existing.resourceId}" branch version "${versionRid}" reuses an existing immutable version id with different content — author a new version instead of editing one in place`,
              );
            }
            versionContentUnverified = comparison.undecidableRefs > 0;
            // Legal: the branch names a version we already hold, byte-identical.
            // If the workspace has since authored past it, say so rather than
            // reporting a bare `unchanged` the preview has already contradicted.
            superseded = versionChanged;
          }
          // This is the ONE place `willMint` is decided, so the reported `action`
          // can never disagree with what is written. An already-materialised version
          // is never re-minted — the row exists and is immutable.
          willMint = versionChanged && !alreadyMaterialised;

          if (existing.archived) {
            restorePipeline(db, existing.id);
            action = 'restored';
          } else if (willMint || rowPatch.concurrency !== undefined || 'folder' in rowPatch) {
            action = 'updated';
          } else if (rowPatch.name !== undefined) {
            action = 'renamed';
          } else if (superseded) {
            action = 'superseded';
          } else {
            action = 'unchanged';
          }
        }

        // `versionMinted` is ORTHOGONAL to `action` (#672): a `restored` pipeline
        // whose branch version doc also changed is `restored` + `versionMinted:true`
        // — a signal the single-valued `action` cannot carry. `willMint` is the one
        // place the mint is decided, so this can never disagree with the write.
        applied.push({
          path: inc.path,
          kind: 'pipeline',
          resourceId,
          action,
          versionMinted: willMint,
          versionContentUnverified,
        });
        if (willMint && version !== undefined) {
          minters.push({
            pipelineId,
            versionRid,
            version,
            callRefs: literalCallRefs(version),
            sourceFilePath: inc.path,
            sourceBlobSha: inc.blobSha,
          });
        }
      }

      // Mint versions in call-dependency order so a co-created callee exists before
      // its caller's doc is validated.
      for (const idx of mintOrder(minters)) {
        const m = minters[idx]!;
        const created = attributedTo(`pipeline ${m.sourceFilePath}`, () =>
          createPipelineVersion(
            db,
            {
              ...m.version,
              pipelineId: m.pipelineId,
              nodes: m.version.nodes.map((n) =>
                remapNodeToDb(n, connById, datasetById, versionById),
              ),
            },
            {
              // Preserve the file's version resourceId (G5c) when present; else the
              // repo mints a fresh one.
              ...(m.versionRid !== null ? { resourceId: m.versionRid } : {}),
              // #3 G6b — stamp git provenance on the mint: source commit (`head`) +
              // branch, plus THIS file's path + blob sha (captured on the minter).
              sourceCommit: head,
              sourceBranch: branch,
              sourceFilePath: m.sourceFilePath,
              sourceBlobSha: m.sourceBlobSha,
            },
          ),
        );
        if (m.versionRid !== null) versionById.set(m.versionRid, created.id);
      }
    };

    // --- Triggers (#3 G5c-2 #670): applied AFTER the version mints, so a binding
    // to a co-created pipeline's brand-new version resolves via `versionById`. ---
    const applyTriggers = (): void => {
      for (const inc of incoming.triggers) {
        const data = inc.data;
        // Existence by DB `resourceId` (getTriggerByResourceId), NOT the classifier
        // plan: the plan's DB snapshot OMITS triggers bound to archived pipelines'
        // versions (serialize omission), so trusting it for create-vs-update could
        // mis-create an existing trigger into a `resourceId` UNIQUE collision.
        const existing =
          inc.resourceId === null ? null : getTriggerByResourceId(db, ownerId, inc.resourceId);
        const label = inc.resourceId ?? '(pre-G1)';

        let action: WorkspaceGitAppliedAction;
        let resourceId: string;
        if (existing === null) {
          assertTriggerWindowBindingsConsistent(data, label);
          const binding = resolveTriggerBinding(data.pipelineVersionId, versionById);
          // #3 G8b-3 — a fresh trigger bound to a version whose connections are
          // unready imports disabled (secrets never travel in git → a
          // secret-requiring connection lands `needs_secret`); the dispatch gate
          // backstops. `buildTriggerWriteInput` folds this via `enabledForReadiness`.
          // #1408 OR17 — and so does one whose watched connection is not ready.
          const watch = resolveWatch(data);
          const connectionsReady = connectionsReadyForBinding(binding) && watch.ready;
          // webhook: the branch carries only the PUBLIC config (no `secretRef`,
          // which `NewTriggerSchema` requires), so a fresh webhook trigger starts
          // with no secret — the operator provisions it via the normal route (G8).
          const writeInput = buildTriggerWriteInput(
            watch.data,
            ownerId,
            binding,
            null,
            connectionsReady,
            watch.storageEvent,
          );
          gateTriggerWrite(writeInput, inc.path);
          const created = createTrigger(
            db,
            writeInput,
            inc.resourceId !== null ? { resourceId: inc.resourceId } : undefined,
          );
          action = 'created';
          resourceId = created.resourceId;
        } else {
          const binding = resolveTriggerBinding(data.pipelineVersionId, versionById);
          // #3 G8b-3 — readiness of the trigger's OWN bound version, computed once
          // and reused by BOTH the content compare (below) and the write (so the two
          // can never disagree, keeping a readiness-force-disabled trigger idempotent
          // — no perpetual `update` churn while the connection stays unready).
          const watch = resolveWatch(data);
          const connectionsReady = connectionsReadyForBinding(binding) && watch.ready;
          // #3 G7 — compare in RESOLVED space: a branch trigger whose binding does
          // not resolve to an owned version normalizes to (null, disabled) — exactly
          // what this apply would persist — so a force-disabled unbound trigger stops
          // re-classifying `update` forever. The DB side is already resolved
          // (`serializeTrigger` renders a stored null binding as null). A genuine
          // enable/disable on a BOUND trigger still differs, so it still propagates.
          // #3 G8b-3 — the readiness predicate folds `enabled`→false for a
          // bound-but-unready trigger too; the form only ever probes the trigger's
          // own binding rid, so `() => connectionsReady` (that binding's readiness)
          // is the exact fact needed.
          const contentChanged =
            normalizedTriggerContentForm(
              watch.data,
              (rid) => versionById.has(rid),
              () => connectionsReady,
            ) !== dbTriggerContentForm(existing, dbRefMaps);
          action = triggerAction(contentChanged, data.name !== existing.name);
          if (action === 'updated') {
            assertTriggerWindowBindingsConsistent(data, label);
            // webhook: PRESERVE the existing local secret while the trigger stays a
            // webhook (never drop it — the branch can't carry it back); clear a
            // now-stale config on a mode change away from webhook.
            const webhook = data.mode === 'webhook' ? existing.webhook : null;
            const writeInput = buildTriggerWriteInput(
              watch.data,
              ownerId,
              binding,
              webhook,
              connectionsReady,
              watch.storageEvent,
            );
            gateTriggerWrite(writeInput, inc.path);
            updateTrigger(db, existing.id, writeInput);
          } else if (action === 'renamed') {
            updateTrigger(db, existing.id, { name: data.name });
          }
          resourceId = existing.resourceId;
        }

        applied.push({
          path: inc.path,
          kind: 'trigger',
          resourceId,
          action,
          versionMinted: false, // triggers have no versions
          versionContentUnverified: false, // ...so no version content to judge
        });
      }
    };

    const appliers: Record<ResourceKind, () => void> = {
      connection: applyConnections,
      dataset: applyDatasets,
      'global-param': applyGlobalParams,
      pipeline: applyPipelines,
      trigger: applyTriggers,
    };
    for (const kind of APPLY_ORDER) appliers[kind]();

    // #3 G8b-3 — the REVERSE gate: an import that left a connection UNREADY (a
    // fresh secret-requiring connection, or an existing one whose kind changed to
    // one) must also disable its pre-existing DB dependent enabled triggers. The
    // branch's own triggers were already force-disabled by the forward gate above;
    // this catches a DB-ONLY trigger (never on the branch, so never visited by the
    // trigger loop) bound to a version referencing the connection, which would
    // otherwise keep a stale `enabled:true` the dispatch gate silently refuses.
    // Mirrors the G8b-2 connection-route reverse gate; `regateTriggersForConnection`
    // is ENABLED-ONLY + idempotent (its own tx nests as a SAVEPOINT), so re-running
    // over the already-disabled branch triggers is a no-op. No result-shape channel
    // is needed — the import route's unconditional post-commit `scheduler.sync()`
    // drops every disabled trigger's pending wakeup.
    for (const connId of touchedConnectionIds) {
      const conn = getConnection(db, connId);
      if (conn !== null && connectionNotReadyReason(conn) !== null) {
        regateTriggersForConnection(db, connId);
      }
    }

    // No resource kind is DEFERRED any more (every recognised resource is applied
    // above); the field is retained in the result contract for forward-compat.
    const deferred: WorkspaceGitDeferredResource[] = [];

    // --- Archive: a DB pipeline whose file is absent from the branch ---
    const archived: WorkspaceGitArchivedResult[] = [];
    for (const proposal of plan.archive) {
      const target = getPipelineByResourceId(db, ownerId, proposal.resourceId);
      if (target === null) continue; // vanished under us — never manufacture one
      const result = archivePipeline(db, target.id);
      if (result === null) continue;
      archived.push({
        resourceId: proposal.resourceId,
        name: result.pipeline.name,
        disabledTriggerIds: result.disabledTriggerIds,
      });
    }

    // #1043 — a non-refused apply can now carry diagnostics: the DB-side
    // resources this import could not compare (and therefore did not consider
    // for archive). Disclosed rather than dropped, on the same principle the
    // branch-side diagnostics follow — the difference is only that these do not
    // refuse. #844 GL6 — the branch globals skipped for a type conflict join
    // them, for the same reason: reported, not refusing.
    return {
      head,
      refused: false,
      applied,
      deferred,
      archived,
      diagnostics: [
        ...serialized.unserializable.map(unserializableDiagnostic),
        ...globalParamConflicts,
      ],
    };
  });
}
