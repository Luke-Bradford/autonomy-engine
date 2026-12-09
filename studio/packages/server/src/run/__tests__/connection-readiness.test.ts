import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CATALOG_VERSION,
  WEB_ACTIVITY_TYPE,
  type ActivityCatalogEntry,
  type NewTrigger,
  type Container,
  type Node,
} from '@autonomy-studio/shared';
import { connections } from '../../db/schema.js';
import { createConnection, deleteConnection, updateConnection } from '../../repo/connections.js';
import { archivePipelineRow, createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion } from '../../repo/pipeline-versions.js';
import { createTrigger, getTrigger, updateTrigger } from '../../repo/triggers.js';
import type { Db } from '../../repo/types.js';
import {
  readyVersionResourceIds,
  connectionDependents,
  regateTriggersForConnection,
  unreadyConnectionsForVersion,
  type CatalogOverride,
} from '../connection-readiness.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import { STUB_SAVE_CATALOG } from '../../__tests__/stub-catalog.js';

/** An `llm_call` node (its catalog `connectionKinds` includes `ollama` +
 * `anthropic_api`) carrying `connectionId`. `config: {}` passes the write gate. */
function llmNode(id: string, connectionId?: string): Node {
  return { id, type: 'llm_call', config: { prompt: 'p' }, connectionId, position: { x: 0, y: 0 } };
}

/** An `if` node — `connectionKinds: []` (never binds a connection). A stray
 * `connectionId` on it must never block enable (it is never dispatch-checked). */
function ifNode(id: string, connectionId?: string): Node {
  return {
    id,
    type: 'if',
    config: { condition: '${params.go}' },
    connectionId,
    position: { x: 0, y: 0 },
  };
}

function versionWithNodes(
  db: Db,
  ownerId: string,
  nodes: Node[],
  containers: Container[] = [],
): string {
  const pipeline = createPipeline(db, { ownerId, name: 'P' });
  return createPipelineVersion(
    db,
    {
      pipelineId: pipeline.id,
      params: [
        { name: 'go', type: 'boolean', required: false },
        { name: 'conn', type: 'string', required: false },
      ],
      outputs: [],
      nodes,
      edges: [],
      containers,
      catalogVersion: CATALOG_VERSION,
    },
    { catalog: STUB_SAVE_CATALOG },
  ).id;
}

/** A credential-less `ollama` connection ⟹ `secretStatus: not_required`, enabled
 * ⟹ READY; `ollama` is in `llm_call`'s connectionKinds. */
function readyConnection(db: Db, ownerId = 'local'): string {
  return createConnection(db, { ownerId, name: 'C', kind: 'ollama', config: {}, secretRef: null })
    .id;
}

/** An `anthropic_api` connection with no secret ⟹ `secretStatus: needs_secret`. */
function needsSecretConnection(db: Db, ownerId = 'local'): string {
  return createConnection(db, {
    ownerId,
    name: 'C',
    kind: 'anthropic_api',
    config: {},
    secretRef: null,
  }).id;
}

// ---------------------------------------------------------------------------
// M1 (#1104) — the PAIRED source/sink binding. Being paired is a CATALOG
// declaration (`sinkConnectionKinds`), and NO shipped entry declares one in this
// build — that inertness is the point (it is what the deliberate no-
// CATALOG_VERSION-bump rests on). So these tests inject a catalog through the
// same override seam `ExecutorDeps.catalog` provides, rather than leaving the
// branch unreachable and therefore unproven.
// ---------------------------------------------------------------------------

/** A one-entry catalog declaring `test_copy` PAIRED: `ollama` in, `anthropic_api` out. */
function pairedCatalog(): CatalogOverride {
  const entry: ActivityCatalogEntry = {
    title: 'Test Copy',
    description: 'A test copy.',
    kind: 'execution',
    category: 'general',
    idempotent: false,
    connectionKinds: ['ollama'],
    sinkConnectionKinds: ['anthropic_api'],
    outputs: [],
    configSchema: z.object({}),
    type: 'test_copy',
  };
  return new Map([[entry.type, entry]]);
}

/** The same entry WITHOUT the sink declaration — single-connection. */
function unpairedCatalog(): CatalogOverride {
  const single = { ...pairedCatalog().get('test_copy')! };
  delete single.sinkConnectionKinds;
  return new Map([['test_copy', single]]);
}

function pairNode(id: string, source: string, sink: string): Node {
  return {
    id,
    type: 'test_copy',
    config: {},
    connectionIds: { source, sink },
    position: { x: 0, y: 0 },
  };
}

describe('M1 #1104 — the paired binding in the readiness gates', () => {
  it('reports an unready SINK end, which a source-only scan would miss', () => {
    const { db } = freshDb();
    const source = readyConnection(db);
    const sink = needsSecretConnection(db);
    const vId = versionWithNodes(db, 'local', [pairNode('n1', source, sink)]);
    expect(unreadyConnectionsForVersion(db, 'local', vId, pairedCatalog())).toEqual([
      { connectionId: sink, reason: 'needs_secret' },
    ]);
  });

  it('reports an unready SOURCE end too, and returns [] when both are ready', () => {
    const { db } = freshDb();
    const bad = needsSecretConnection(db);
    const good = readyConnection(db);
    // `anthropic_api` is the declared SINK kind, so it is a legal ref at that end
    // — kind-validity is dispatch's domain, not this gate's (see the module doc).
    const vBad = versionWithNodes(db, 'local', [pairNode('n1', bad, bad)]);
    expect(unreadyConnectionsForVersion(db, 'local', vBad, pairedCatalog())).toEqual([
      { connectionId: bad, reason: 'needs_secret' },
    ]); // deduped across the two ends, as the singular scan dedupes across nodes

    // Both ends READY. Kind-validity is deliberately NOT this gate's business
    // (the module doc: a ready-but-wrong-kind ref fails at dispatch as
    // CONNECTION_KIND_INVALID), so a second ready `ollama` is a valid fixture for
    // the sink end here and keeps the fixture to what readiness actually reads.
    const vOk = versionWithNodes(db, 'local', [pairNode('n2', good, readyConnection(db))]);
    expect(unreadyConnectionsForVersion(db, 'local', vOk, pairedCatalog())).toEqual([]);
  });

  it('#1600 OR41 C6c-1a — reports an unready LOG end where the catalog declares one', () => {
    const { db } = freshDb();
    const good = readyConnection(db);
    const log = needsSecretConnection(db);
    // A real Copy · Files as-is node, so the write gate accepts its log end; the
    // gate under test reads the override catalog's entry for its type.
    const node: Node = {
      ...pairNode('n1', good, good),
      type: 'copy_files',
      config: { sourcePath: 'in', logTo: 'folder', logFolder: 'logs' },
    };
    node.connectionIds = { ...node.connectionIds!, log };
    const vId = versionWithNodes(db, 'local', [node]);
    const entry = { ...pairedCatalog().get('test_copy')!, type: 'copy_files' };
    const logged: CatalogOverride = new Map([
      ['copy_files', { ...entry, logConnectionKinds: ['ollama'] }],
    ]);
    expect(unreadyConnectionsForVersion(db, 'local', vId, logged)).toEqual([
      { connectionId: log, reason: 'needs_secret' },
    ]);
    // Inert, as dispatch leaves it, where the catalog declares no log connection.
    const unlogged: CatalogOverride = new Map([['copy_files', entry]]);
    expect(unreadyConnectionsForVersion(db, 'local', vId, unlogged)).toEqual([]);
  });

  it('SKIPS a ${} -dynamic end, exactly as the singular scan does', () => {
    // The end resolves at dispatch, so it is unresolvable here. Without the skip
    // `getConnection` would be handed a raw template, return null, and report a
    // spurious `missing` — refusing to enable a trigger that dispatches fine.
    const { db } = freshDb();
    const sink = needsSecretConnection(db);
    const vId = versionWithNodes(db, 'local', [pairNode('n1', '${params.conn}', sink)]);
    expect(unreadyConnectionsForVersion(db, 'local', vId, pairedCatalog())).toEqual([
      { connectionId: sink, reason: 'needs_secret' },
    ]);
  });

  it('leaves a stray connectionIds INERT on an activity the catalog does not declare paired', () => {
    // Symmetric with the dispatch gate: which binding counts is the CATALOG's
    // answer. A stray pair is never dispatched, so it must not block enable.
    const { db } = freshDb();
    const sink = needsSecretConnection(db);
    const vId = versionWithNodes(db, 'local', [pairNode('n1', readyConnection(db), sink)]);
    expect(unreadyConnectionsForVersion(db, 'local', vId, unpairedCatalog())).toEqual([]);
  });

  it('the IMPORT-PREVIEW readiness domain inherits the pair too (the third gate)', () => {
    // `readyVersionResourceIds` is a pass-through, but "threaded through all
    // three gates so a caller cannot disagree" is only true if it is threaded —
    // an untested pass-through is where a dropped argument hides.
    const { db } = freshDb();
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [pairNode('n1', readyConnection(db), needsSecretConnection(db))],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    );
    // Paired: the unready SINK drops the version out of the ready domain.
    expect(readyVersionResourceIds(db, 'local', pairedCatalog()).has(version.resourceId)).toBe(
      false,
    );
    // Unpaired: the same pair is inert, so the version is ready.
    expect(readyVersionResourceIds(db, 'local', unpairedCatalog()).has(version.resourceId)).toBe(
      true,
    );
  });

  it('the REVERSE gate inherits the pair: a sink going unready disables its dependents', () => {
    // "Inherits it for free" is asserted, not assumed — this is the path that
    // keeps an `enabled` flag from going stale after a post-hoc secret change.
    const { db } = freshDb();
    const sink = needsSecretConnection(db);
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    const vId = createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [pairNode('n1', readyConnection(db), sink)],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
    const tId = triggerOn(db, 'local', vId);
    expect(regateTriggersForConnection(db, sink, pairedCatalog())).toEqual([tId]);
    expect(getTrigger(db, tId)!.enabled).toBe(false);
  });
});

describe('unreadyConnectionsForVersion (#3 G8b enable-time gate)', () => {
  it('returns [] when every referenced connection is READY', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', connId)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([]);
  });

  it('flags a needs_secret connection', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', connId)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: connId, reason: 'needs_secret' },
    ]);
  });

  it('flags a disabled connection', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    // No enable-toggle write path yet (G8b-2); flip the flag directly.
    db.update(connections).set({ enabled: false }).where(eq(connections.id, connId)).run();
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', connId)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: connId, reason: 'disabled' },
    ]);
  });

  it('flags a literal reference to a connection that does not exist as missing', () => {
    const { db } = freshDb();
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', 'conn_does_not_exist')]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: 'conn_does_not_exist', reason: 'missing' },
    ]);
  });

  it('#1600 C0c — skips an INACTIVE node: its unfinished connection does not block the gate', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const off: Node = { ...llmNode('n1', connId), state: 'inactive' };
    const versionId = versionWithNodes(db, 'local', [off, llmNode('n2', 'conn_does_not_exist')]);
    // Only the ACTIVE node's connection is reported.
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: 'conn_does_not_exist', reason: 'missing' },
    ]);
    const onlyOff = versionWithNodes(db, 'local', [off]);
    expect(unreadyConnectionsForVersion(db, 'local', onlyOff)).toEqual([]);
  });

  it('#1600 C0e — skips a node inside an INACTIVE container, and only that', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const stage: Container = { id: 'c', kind: 'stage', children: ['n1'] };
    const off = versionWithNodes(
      db,
      'local',
      [llmNode('n1', connId)],
      [{ ...stage, state: 'inactive' }],
    );
    expect(unreadyConnectionsForVersion(db, 'local', off)).toEqual([]);
    const on = versionWithNodes(db, 'local', [llmNode('n1', connId)], [stage]);
    expect(unreadyConnectionsForVersion(db, 'local', on)).toHaveLength(1);
  });

  it('folds a CROSS-OWNER connection to missing (never confirms another owner’s connection)', () => {
    const { db } = freshDb();
    // A perfectly READY connection owned by someone else — must NOT read as ready
    // for `local`; it folds to `missing`, enumeration-resistant like dispatch.
    const foreign = readyConnection(db, 'other');
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', foreign)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: foreign, reason: 'missing' },
    ]);
  });

  it('SKIPS a ${}-dynamic connectionId (unresolvable statically — the dispatch gate’s domain)', () => {
    const { db } = freshDb();
    // Dynamic ref that would resolve to nothing — still not flagged at enable.
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', '${params.conn}')]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([]);
  });

  it('SKIPS a stray connectionId on a connection-less activity (never dispatch-checked)', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    // An `if` node (connectionKinds []) carrying a not-ready connectionId — the
    // executor never resolves it, so it must not block enable.
    const versionId = versionWithNodes(db, 'local', [ifNode('n1', connId)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([]);
  });

  it('SKIPS a required-connection node that carries NO connectionId (structural, not readiness)', () => {
    const { db } = freshDb();
    // An `llm_call` with no connectionId fails dispatch as CONNECTION_MISSING —
    // the unbound/structural domain, not the secret-readiness gate’s concern.
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', undefined)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([]);
  });

  it('DEDUPES: two nodes referencing the same unready connection report it once', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const versionId = versionWithNodes(db, 'local', [llmNode('n1', connId), llmNode('n2', connId)]);
    expect(unreadyConnectionsForVersion(db, 'local', versionId)).toEqual([
      { connectionId: connId, reason: 'needs_secret' },
    ]);
  });

  it('returns [] for an absent version id (never the guard for an unbound trigger)', () => {
    const { db } = freshDb();
    expect(unreadyConnectionsForVersion(db, 'local', 'pv_nope')).toEqual([]);
  });

  it('accepts a NULL owner (a null-owner trigger scope), mirroring resolveConnection', () => {
    const { db } = freshDb();
    // A shared (null-owner) connection resolves for a null-owner scope; an OWNED
    // connection folds to `missing` for that scope (the resolveConnection fold).
    const shared = createConnection(db, {
      ownerId: null,
      name: 'Shared',
      kind: 'anthropic_api',
      config: {},
      secretRef: null,
    }).id;
    const owned = needsSecretConnection(db, 'someone');
    const vShared = versionWithNodes(db, 'local', [llmNode('n1', shared)]);
    const vOwned = versionWithNodes(db, 'local', [llmNode('n1', owned)]);
    expect(unreadyConnectionsForVersion(db, null, vShared)).toEqual([
      { connectionId: shared, reason: 'needs_secret' },
    ]);
    expect(unreadyConnectionsForVersion(db, null, vOwned)).toEqual([
      { connectionId: owned, reason: 'missing' },
    ]);
  });
});

/** Bind a trigger to a version, referencing `connId` on an `llm_call` node. */
function triggerOn(
  db: Db,
  ownerId: string | null,
  versionId: string | null,
  enabled = true,
): string {
  const input: NewTrigger = {
    ownerId,
    name: 'T',
    pipelineVersionId: versionId,
    params: {},
    mode: 'schedule',
    schedule: '0 2 * * *',
    webhook: null,
    concurrency: { policy: 'skip_if_running' },
    runWindows: null,
    enabled,
  };
  return createTrigger(db, input).id;
}

function versionRef(db: Db, ownerId: string, connId: string): string {
  return versionWithNodes(db, ownerId, [llmNode('n1', connId)]);
}

describe('regateTriggersForConnection (#3 G8b-2 reverse-gate)', () => {
  it('disables an enabled trigger bound to a version referencing a now-unready connection', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    expect(regateTriggersForConnection(db, connId)).toEqual([tId]);
    expect(getTrigger(db, tId)!.enabled).toBe(false);
  });

  it('is a NO-OP when the connection is still READY (dependents stay enabled)', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    expect(getTrigger(db, tId)!.enabled).toBe(true);
  });

  it('leaves a trigger whose version does NOT reference the connection untouched', () => {
    const { db } = freshDb();
    const changed = needsSecretConnection(db);
    const other = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', other));
    expect(regateTriggersForConnection(db, changed)).toEqual([]);
    expect(getTrigger(db, tId)!.enabled).toBe(true);
  });

  it('never re-reports or re-writes an ALREADY-disabled dependent (no updatedAt churn)', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const off = updateTrigger(db, triggerOn(db, 'local', versionRef(db, 'local', connId)), {
      enabled: false,
    })!;
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    expect(getTrigger(db, off.id)!.updatedAt).toBe(off.updatedAt);
  });

  it('skips an UNBOUND (null-version) trigger — it can never fire, never a dependent', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const tId = triggerOn(db, 'local', null);
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    expect(getTrigger(db, tId)!.enabled).toBe(true);
  });

  it('is idempotent (a second call disables nothing new)', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    expect(regateTriggersForConnection(db, connId)).toEqual([tId]);
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
  });

  it('SKIPS a ${}-dynamic connectionId (dispatch-gate domain — parity with the enable gate)', () => {
    const { db } = freshDb();
    const connId = needsSecretConnection(db);
    const vId = versionWithNodes(db, 'local', [llmNode('n1', '${params.conn}')]);
    const tId = triggerOn(db, 'local', vId);
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    expect(getTrigger(db, tId)!.enabled).toBe(true);
  });

  it('a SHARED (null-owner) unready connection disables dependents across MULTIPLE owners', () => {
    const { db } = freshDb();
    const shared = createConnection(db, {
      ownerId: null,
      name: 'Shared',
      kind: 'anthropic_api',
      config: {},
      secretRef: null,
    }).id;
    const tA = triggerOn(db, 'ownerA', versionRef(db, 'ownerA', shared));
    const tB = triggerOn(db, 'ownerB', versionRef(db, 'ownerB', shared));
    expect(regateTriggersForConnection(db, shared).sort()).toEqual([tA, tB].sort());
    expect(getTrigger(db, tA)!.enabled).toBe(false);
    expect(getTrigger(db, tB)!.enabled).toBe(false);
  });

  it('after a connection is DELETED, dependents fold to `missing` and are disabled', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    deleteConnection(db, connId);
    expect(regateTriggersForConnection(db, connId)).toEqual([tId]);
    expect(getTrigger(db, tId)!.enabled).toBe(false);
  });

  it('an OWNED unready connection also disables an (import-smuggled) FOREIGN trigger — it folds to `missing`, still an unready reason, and is correct to disable', () => {
    const { db } = freshDb();
    // A connection owned by `ownerA`, needs_secret. `ownerB` has a trigger whose
    // version literally references it (a state the enable gate would refuse, but
    // an import path could smuggle in). From B's scope the connection folds to
    // `missing`, which matches — B genuinely cannot resolve A's private
    // connection, so disabling is correct.
    const owned = needsSecretConnection(db, 'ownerA');
    const foreign = triggerOn(db, 'ownerB', versionRef(db, 'ownerB', owned));
    expect(regateTriggersForConnection(db, owned)).toEqual([foreign]);
    expect(getTrigger(db, foreign)!.enabled).toBe(false);
  });
});

/**
 * #1211 — the PREVIEW of the reverse gate: what a `kind` PATCH or a DELETE would
 * switch off, read BEFORE the write, so the Connections page can say it.
 *
 * THE PARITY PIN is the first test and is the reason this lives beside the
 * reverse gate rather than in its own file: a preview that diverges from the
 * write it describes is worse than no preview, so the equivalence is asserted
 * against `regateTriggersForConnection` itself rather than against a
 * hand-written expectation of it.
 */
describe('connectionDependents (#1211 reverse-gate PREVIEW)', () => {
  it('names EXACTLY the triggers the kind-change regate then disables', () => {
    const { db } = freshDb();
    // Still READY at preview time — which is the whole point: the operator is
    // told before the transition, not after it.
    const connId = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    const other = triggerOn(db, 'local', versionRef(db, 'local', readyConnection(db)));

    const preview = connectionDependents(db, 'local', connId);
    expect(preview.triggers.map((t) => t.id)).toEqual([tId]);
    expect(preview.dynamic).toEqual([]);

    // Now perform the transition the form was warning about, and compare.
    updateConnection(db, connId, { kind: 'anthropic_api', secretRef: null });
    expect(regateTriggersForConnection(db, connId)).toEqual(preview.triggers.map((t) => t.id));
    expect(getTrigger(db, other)!.enabled).toBe(true);
  });

  it('names EXACTLY the triggers the DELETE regate then disables', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));

    const preview = connectionDependents(db, 'local', connId);
    expect(preview.triggers.map((t) => t.id)).toEqual([tId]);

    deleteConnection(db, connId);
    expect(regateTriggersForConnection(db, connId)).toEqual(preview.triggers.map((t) => t.id));
  });

  it('carries each trigger NAME, because the advisory names them rather than counting them', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    triggerOn(db, 'local', versionRef(db, 'local', connId));
    expect(connectionDependents(db, 'local', connId).triggers[0]!.name).toBe('T');
  });

  it('skips an ALREADY-disabled trigger — the regate never touches one either', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const tId = triggerOn(db, 'local', versionRef(db, 'local', connId));
    updateTrigger(db, tId, { enabled: false });
    expect(connectionDependents(db, 'local', connId).triggers).toEqual([]);
  });

  it('skips an UNBOUND (null-version) trigger', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    triggerOn(db, 'local', null);
    expect(connectionDependents(db, 'local', connId).triggers).toEqual([]);
  });

  it('REPORTS a ${}-dynamic connection ref rather than skipping it silently', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const vId = versionWithNodes(db, 'local', [llmNode('n1', '${params.conn}')]);
    const tId = triggerOn(db, 'local', vId);

    const preview = connectionDependents(db, 'local', connId);
    // Not a dependent — the reverse gate would not disable it (parity), ...
    expect(preview.triggers).toEqual([]);
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    // ... but the surface must not read this as an earned "nothing depends on it".
    expect(preview.dynamic).toEqual([{ id: tId, name: 'T', nodeIds: ['n1'] }]);
  });

  it('is OWNER-SCOPED: a foreign trigger the regate WOULD disable is not named', () => {
    const { db } = freshDb();
    // The documented lower bound (`ConnectionDependentsResponseSchema`): the
    // regate disables this foreign dependent, and the owner-scoped read cannot
    // name it without pointing at a row invisible from every list route.
    const owned = readyConnection(db, 'ownerA');
    const foreign = triggerOn(db, 'ownerB', versionRef(db, 'ownerB', owned));

    expect(connectionDependents(db, 'ownerA', owned).triggers).toEqual([]);

    deleteConnection(db, owned);
    expect(regateTriggersForConnection(db, owned)).toEqual([foreign]);
  });

  it('reports a PAIRED node whose BOTH ends are dynamic ONCE, not once per end', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    // The `dynamic` bucket points at a NODE, so a node contributes at most one
    // entry however many of its ends are expressions — otherwise the advisory
    // would count one trigger twice and say "2 enabled triggers (router,
    // router)".
    const vId = versionWithNodes(db, 'local', [pairNode('n1', '${params.conn}', '${params.go}')]);
    const tId = triggerOn(db, 'local', vId);

    const preview = connectionDependents(db, 'local', connId, pairedCatalog());
    expect(preview.dynamic).toEqual([{ id: tId, name: 'T', nodeIds: ['n1'] }]);
  });

  it('reports a trigger whose version has TWO dynamic nodes ONCE, naming both nodes', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    // The advisory names TRIGGERS, so a row per node would have it say
    // "2 enabled triggers (T, T)" over a single trigger. The paired-ends dedupe
    // one level down does not cover this: these are two separate nodes.
    const vId = versionWithNodes(db, 'local', [
      llmNode('n1', '${params.conn}'),
      llmNode('n2', '${params.conn}'),
    ]);
    const tId = triggerOn(db, 'local', vId);

    expect(connectionDependents(db, 'local', connId).dynamic).toEqual([
      { id: tId, name: 'T', nodeIds: ['n1', 'n2'] },
    ]);
  });

  it('puts a trigger in ONE bucket: a settled dependent is never also "dynamic"', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    // One node names the connection outright, another routes on an expression.
    // The trigger's fate is SETTLED by the first, so the second adds nothing —
    // and reporting both would have the advisory read "switches off 1 enabled
    // trigger (T) ... 1 other enabled trigger (T)", naming one trigger twice.
    const vId = versionWithNodes(db, 'local', [
      llmNode('n1', connId),
      llmNode('n2', '${params.conn}'),
    ]);
    const tId = triggerOn(db, 'local', vId);

    const preview = connectionDependents(db, 'local', connId);
    expect(preview.triggers).toEqual([{ id: tId, name: 'T' }]);
    expect(preview.dynamic).toEqual([]);

    // And the settled half is still true: the regate disables exactly it.
    deleteConnection(db, connId);
    expect(regateTriggersForConnection(db, connId)).toEqual([tId]);
  });

  it('parses ONE version doc however many triggers pin it', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const vId = versionRef(db, 'local', connId);
    const a = triggerOn(db, 'local', vId);
    const b = triggerOn(db, 'local', vId);
    expect(
      connectionDependents(db, 'local', connId)
        .triggers.map((t) => t.id)
        .sort(),
    ).toEqual([a, b].sort());
  });
});

describe('connectionDependents — the NODE buckets (#1252)', () => {
  function versionOf(db: Db, pipelineId: string, nodes: Node[]): string {
    return createPipelineVersion(
      db,
      {
        pipelineId,
        params: [{ name: 'conn', type: 'string', required: false }],
        outputs: [],
        nodes,
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
  }

  it('names a latest-version node with no trigger bound at all, with the kinds its activity accepts', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const vId = versionRef(db, 'local', connId);
    const preview = connectionDependents(db, 'local', connId);
    expect(preview.triggers).toEqual([]);
    expect(preview.nodes).toEqual([
      expect.objectContaining({
        versionId: vId,
        nodeId: 'n1',
        nodeType: 'llm_call',
        acceptedKinds: ['anthropic_api', 'openai_api', 'ollama', 'agent_cli'],
      }),
    ]);
    expect(preview.dynamicNodes).toEqual([]);
  });

  it('leaves out a node on ANOTHER connection, and one of an archived pipeline', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    versionRef(db, 'local', readyConnection(db));
    const archived = createPipeline(db, { ownerId: 'local', name: 'Old' });
    versionOf(db, archived.id, [llmNode('gone', connId)]);
    archivePipelineRow(db, archived.id);
    expect(connectionDependents(db, 'local', connId).nodes).toEqual([]);
  });

  it('reports a SINK end with the sink kinds, and a both-ends node with their intersection', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const elsewhere = readyConnection(db);
    versionWithNodes(db, 'local', [
      pairNode('sinkOnly', elsewhere, connId),
      pairNode('both', connId, connId),
    ]);
    const byNode = Object.fromEntries(
      connectionDependents(db, 'local', connId, pairedCatalog()).nodes.map((n) => [
        n.nodeId,
        n.acceptedKinds,
      ]),
    );
    // pairedCatalog: source accepts ollama, sink accepts anthropic_api.
    expect(byNode).toEqual({ sinkOnly: ['anthropic_api'], both: [] });
  });

  it('walks a trigger-pinned OLD version as well as the latest, enabled or not', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    const v1 = versionOf(db, pipeline.id, [llmNode('old', connId)]);
    const v2 = versionOf(db, pipeline.id, [llmNode('new', connId)]);
    triggerOn(db, 'local', v1, false);
    const seen = connectionDependents(db, 'local', connId).nodes.map((n) => [
      n.versionId,
      n.nodeId,
    ]);
    expect(seen).toEqual([
      [v1, 'old'],
      [v2, 'new'],
    ]);
  });

  it('a literal end naming it WINS over a ${}-dynamic other end — settled, not unsettled', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    versionWithNodes(db, 'local', [pairNode('mixed', connId, '${params.conn}')]);
    const preview = connectionDependents(db, 'local', connId, pairedCatalog());
    expect(preview.nodes.map((n) => [n.nodeId, n.acceptedKinds])).toEqual([['mixed', ['ollama']]]);
    expect(preview.dynamicNodes).toEqual([]);
  });

  it('reports a ${}-dynamic reference as UNSETTLED rather than dropping it', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    const vId = versionWithNodes(db, 'local', [llmNode('router', '${params.conn}')]);
    const preview = connectionDependents(db, 'local', connId);
    expect(preview.nodes).toEqual([]);
    expect(preview.dynamicNodes).toEqual([
      expect.objectContaining({ versionId: vId, nodeId: 'router' }),
    ]);
  });

  it('is owner-scoped — a node of another owner is not named', () => {
    const { db } = freshDb();
    const connId = readyConnection(db);
    versionRef(db, 'someone-else', connId);
    expect(connectionDependents(db, 'local', connId).nodes).toEqual([]);
  });
});

describe('#1600 OR41 C11c-2 — a Web with no Request URL', () => {
  const web = (config: Record<string, unknown>): Node => ({
    id: 'w',
    type: WEB_ACTIVITY_TYPE,
    connectionId: 'gone',
    config: { waitForCallback: true, ...config },
    position: { x: 0, y: 0 },
  });

  it('never blocks enable on a connection it never resolves', () => {
    const { db } = freshDb();
    const waits = versionWithNodes(db, 'local', [web({})]);
    expect(unreadyConnectionsForVersion(db, 'local', waits)).toEqual([]);
    const sends = versionWithNodes(db, 'local', [web({ url: '/x', method: 'POST' })]);
    expect(unreadyConnectionsForVersion(db, 'local', sends)).toEqual([
      { connectionId: 'gone', reason: 'missing' },
    ]);
  });
});

// #1408 OR17 — a storage event trigger depends on the connection it watches.
describe('a storage event trigger depends on its watched connection', () => {
  function watcherOn(db: Db, connectionId: string): string {
    return createTrigger(db, {
      ownerId: 'local',
      name: 'On arrival',
      pipelineVersionId: versionWithNodes(db, 'local', []),
      params: {},
      mode: 'storage_event',
      schedule: null,
      webhook: null,
      storageEvent: { connectionId, folderPath: 'inbox' },
      concurrency: { policy: 'queue' },
      runWindows: null,
      enabled: true,
    }).id;
  }

  function fsConnection(db: Db): string {
    return createConnection(db, {
      ownerId: 'local',
      name: 'Drop folder',
      kind: 'fs',
      config: { roots: ['/tmp'] },
      secretRef: null,
    }).id;
  }

  it('the preview names it, and deleting the connection disables it', () => {
    const { db } = freshDb();
    const connId = fsConnection(db);
    const tId = watcherOn(db, connId);
    const other = watcherOn(db, fsConnection(db));

    expect(connectionDependents(db, 'local', connId).triggers).toEqual([
      { id: tId, name: 'On arrival' },
    ]);
    deleteConnection(db, connId);
    expect(regateTriggersForConnection(db, connId)).toEqual([tId]);
    expect(getTrigger(db, tId)!.enabled).toBe(false);
    expect(getTrigger(db, other)!.enabled).toBe(true);
  });

  it('is left alone while the watched connection is still ready', () => {
    const { db } = freshDb();
    const connId = fsConnection(db);
    const tId = watcherOn(db, connId);
    expect(regateTriggersForConnection(db, connId)).toEqual([]);
    expect(getTrigger(db, tId)!.enabled).toBe(true);
  });
});
