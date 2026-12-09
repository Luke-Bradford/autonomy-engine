import { describe, expect, it } from 'vitest';
import { ZodError, type z } from 'zod';
import {
  CATALOG_VERSION,
  ConnectionSchema,
  DatasetSchema,
  NewConnectionSchema,
  NewDatasetSchema,
  NewPipelineSchema,
  NewPipelineVersionSchema,
  NewTriggerSchema,
  PipelineSchema,
  PipelineVersionSchema,
  RESOURCE_KINDS,
  TriggerSchema,
  type NewPipelineVersion,
  type NewTrigger,
} from '@autonomy-studio/shared';
import {
  archivePipeline,
  createConnection,
  createDataset,
  createGlobalParam,
  createPipeline,
  createPipelineVersion,
  createSecret,
  createTrigger,
  deleteConnection,
  getConnectionByResourceId,
  getDatasetByResourceId,
  getLatestPipelineVersion,
  getPipeline,
  getPipelineByResourceId,
  getTrigger,
  getTriggerByResourceId,
  listConnections,
  listDatasets,
  listOwnerGlobalParams,
  listPipelineVersions,
  listPipelines,
  listTriggers,
  updateConnection,
  updateDataset,
  updateGlobalParam,
  updatePipeline,
  updateTrigger,
} from '../../repo/index.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import {
  APPLY_ORDER,
  APPLY_RANK,
  applyWorkspace,
  attributedTo,
  SERVER_SUPPLIED_WRITE_KEYS,
  WorkspaceApplyError,
} from '../workspace-apply.js';
import { parseWorkspaceFiles, type ParsedWorkspace } from '../workspace-parse.js';
import {
  describeUnserializable,
  serializeWorkspace,
  serializeWorkspaceTolerant,
} from '../workspace-serialize.js';

/** The branch snapshot of a DB workspace: serialize + parse through the same
 * path a real committed branch takes. This IS the `incoming` an import applies. */
function snapshot(db: ReturnType<typeof freshDb>['db'], ownerId = 'local'): ParsedWorkspace {
  return parseWorkspaceFiles(serializeWorkspace(db, ownerId));
}

/** #3 G6b — a deterministic git blob sha for a file path (the git reader would
 * supply the real one; the DB-snapshot path leaves it `null`). */
const blobShaFor = (path: string) => `blob-${path}`;

/** #3 G6b — a branch snapshot as the git reader would deliver it: every pipeline
 * file carries the git blob sha of its content, so an apply mint can stamp
 * provenance. Mirrors `readWorkspaceFilesAtRef` populating `WorkspaceFile.blobSha`. */
function gitSnapshot(db: ReturnType<typeof freshDb>['db'], ownerId = 'local'): ParsedWorkspace {
  const ws = snapshot(db, ownerId);
  return {
    ...ws,
    pipelines: ws.pipelines.map((p) => ({ ...p, blobSha: blobShaFor(p.path) })),
  };
}

function baseVersion(pipelineId: string): NewPipelineVersion {
  return {
    pipelineId,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
}

function triggerOn(pipelineVersionId: string): NewTrigger {
  return {
    ownerId: 'local',
    name: 'Nightly',
    pipelineVersionId,
    params: {},
    mode: 'schedule',
    schedule: '0 2 * * *',
    webhook: null,
    concurrency: { policy: 'skip_if_running' },
    runWindows: null,
    enabled: true,
  };
}

// #1112 (M2, data-movement spec §2.3) — the apply's phase ORDER. The `appliers`
// record inside `applyWorkspace` is exhaustive over `ResourceKind` by type, so
// the compiler already refuses a kind with no handler. What the compiler CANNOT
// see is a rank: `APPLY_RANK` holds hand-typed numbers, and two kinds sharing
// one would sort by `RESOURCE_KINDS` declaration order instead — silently, since
// `Array.prototype.sort` is stable. These pin what the type cannot.
describe('APPLY_ORDER (#1112 — the apply phase order)', () => {
  it('runs every resource kind exactly once', () => {
    expect([...APPLY_ORDER].sort()).toEqual([...RESOURCE_KINDS].sort());
    expect(APPLY_ORDER).toHaveLength(RESOURCE_KINDS.length);
  });

  it('gives every kind a DISTINCT rank, so the order is never decided by a tie', () => {
    const ranks = RESOURCE_KINDS.map((kind) => APPLY_RANK[kind]);
    expect(new Set(ranks).size).toBe(ranks.length);
  });

  // The dependency order itself, stated as the two properties that make it
  // load-bearing rather than as a literal list: a pipeline version's nodes remap
  // connection refs onto DB ids (so connections must already exist), and a
  // trigger binds a version that the pipeline phase mints (#3 G5c-2 #670).
  it('applies connections before pipelines, and pipelines before triggers', () => {
    expect(APPLY_ORDER.indexOf('connection')).toBeLessThan(APPLY_ORDER.indexOf('pipeline'));
    expect(APPLY_ORDER.indexOf('pipeline')).toBeLessThan(APPLY_ORDER.indexOf('trigger'));
  });

  // #1114 — `dataset` sits BETWEEN connections and pipelines, and both halves
  // need pinning here rather than only in the functional tests. The first half
  // is exercised there (a dataset resolves its store against `connById`); the
  // SECOND is not exercised by anything yet, because nothing makes a pipeline
  // reference a dataset until M3 — so without this assertion the ordering the
  // ticket names as a deliverable could be silently reversed and every test
  // would still pass, right up until M3 made it a real bug.
  it('applies datasets after connections and before pipelines', () => {
    expect(APPLY_ORDER.indexOf('connection')).toBeLessThan(APPLY_ORDER.indexOf('dataset'));
    expect(APPLY_ORDER.indexOf('dataset')).toBeLessThan(APPLY_ORDER.indexOf('pipeline'));
  });

  // #844 GL6 — a pulled pipeline version is minted through the save gate, which
  // types `${global.x}` against the STORED globals. The functional test below
  // ("a pulled pipeline that reads a pulled global") exercises it too.
  it('applies global parameters before pipelines', () => {
    expect(APPLY_ORDER.indexOf('global-param')).toBeLessThan(APPLY_ORDER.indexOf('pipeline'));
  });
});

describe('applyWorkspace (#3 G5c-1)', () => {
  it('creates connections + pipelines from a branch, preserving resourceIds and remapping node refs', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'My Conn',
      kind: 'http',
      config: { baseUrl: 'https://x' },
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const srcVersion = createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: conn.id,
          position: { x: 0, y: 0 },
        },
      ],
    });
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');

    expect(result.refused).toBe(false);
    expect(result.head).toBe('sha1');
    expect(result.applied.map((a) => a.action)).toEqual(['created', 'created']);

    const tgtConn = getConnectionByResourceId(tgt, 'local', conn.resourceId);
    expect(tgtConn?.resourceId).toBe(conn.resourceId);
    // secretRef is never imported.
    expect(tgtConn?.secretRef).toBeNull();

    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId);
    expect(tgtPipe).not.toBeNull();
    const tgtVersion = getLatestPipelineVersion(tgt, tgtPipe!.id)!;
    // The version resourceId is PRESERVED (a re-pull recognises the same version).
    expect(tgtVersion.resourceId).toBe(srcVersion.resourceId);
    // The node's connectionId is remapped to the TARGET connection's DB id, not
    // the source id, not the resourceId.
    expect(tgtVersion.nodes[0]!.connectionId).toBe(tgtConn!.id);
    expect(tgtVersion.nodes[0]!.connectionId).not.toBe(conn.id);
  });

  // #1408 OR17 — a storage watch's connection, resourceId → the target's DB id.
  describe('a storage event trigger', () => {
    function watchedWorkspace(src: ReturnType<typeof freshDb>['db']) {
      const conn = createConnection(src, {
        ownerId: 'local',
        name: 'Drop folder',
        kind: 'fs',
        config: { roots: ['/tmp'] },
        secretRef: null,
      });
      const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
      const version = createPipelineVersion(src, baseVersion(pipe.id));
      const trigger = createTrigger(src, {
        ...triggerOn(version.id),
        name: 'On arrival',
        mode: 'storage_event',
        schedule: null,
        storageEvent: { connectionId: conn.id, folderPath: 'inbox', fileName: '*.csv' },
      });
      return { conn, trigger };
    }

    it("remaps the watch onto the target's connection, and a re-pull is unchanged", () => {
      const src = freshDb().db;
      const { conn, trigger } = watchedWorkspace(src);
      const incoming = snapshot(src);

      const tgt = freshDb().db;
      expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);
      const tgtConn = getConnectionByResourceId(tgt, 'local', conn.resourceId)!;
      const applied = getTriggerByResourceId(tgt, 'local', trigger.resourceId)!;
      expect(applied.storageEvent).toEqual({
        connectionId: tgtConn.id,
        folderPath: 'inbox',
        fileName: '*.csv',
        recursive: false,
        pollSeconds: 60,
      });
      expect(applied.enabled).toBe(true);

      const again = applyWorkspace(tgt, 'local', incoming, 'sha2', 'main');
      expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
    });

    it('drops a watch whose connection is not on the branch or here, and lands it disabled, once', () => {
      const src = freshDb().db;
      const { conn, trigger } = watchedWorkspace(src);
      const incoming = snapshot(src);
      const withoutConn: ParsedWorkspace = {
        ...incoming,
        connections: incoming.connections.filter((c) => c.resourceId !== conn.resourceId),
      };

      const tgt = freshDb().db;
      expect(applyWorkspace(tgt, 'local', withoutConn, 'sha1', 'main').refused).toBe(false);
      const applied = getTriggerByResourceId(tgt, 'local', trigger.resourceId)!;
      expect(applied.storageEvent).toBeNull();
      expect(applied.enabled).toBe(false);

      const again = applyWorkspace(tgt, 'local', withoutConn, 'sha2', 'main');
      expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
    });
  });

  /** M1 (#1104) — a one-pipeline workspace whose only node binds a SOURCE and a
   * SINK, plus the branch snapshot of it (both ends already in resourceId-space,
   * which is what an apply consumes). */
  function pairedSnapshot(src: ReturnType<typeof freshDb>['db']) {
    const source = createConnection(src, {
      ownerId: 'local',
      name: 'Src',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const sink = createConnection(src, {
      ownerId: 'local',
      name: 'Snk',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionIds: { source: source.id, sink: sink.id },
          position: { x: 0, y: 0 },
        },
      ],
    });
    return { source, sink, pipe, incoming: snapshot(src) };
  }

  it('M1 (#1104) — remaps BOTH ends of a connectionIds pair to TARGET db ids', () => {
    const src = freshDb().db;
    const { source, sink, pipe, incoming } = pairedSnapshot(src);

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtSource = getConnectionByResourceId(tgt, 'local', source.resourceId)!;
    const tgtSink = getConnectionByResourceId(tgt, 'local', sink.resourceId)!;
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const node = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!;

    // Each end resolves to the TARGET row — not the source db id, and (the real
    // hazard) not the resourceId riding through untouched on a rest spread.
    expect(node.connectionIds).toEqual({ source: tgtSource.id, sink: tgtSink.id });
    expect(node.connectionIds!.source).not.toBe(source.resourceId);
    expect(node.connectionIds!.sink).not.toBe(sink.id);
  });

  it('#1600 OR41 C6c-1a — remaps the LOG end to its TARGET db id, and names it when it dangles', () => {
    const src = freshDb().db;
    const { pipe, incoming } = pairedSnapshot(src);
    const logs = createConnection(src, {
      ownerId: 'local',
      name: 'Logs',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const node = incoming.pipelines[0]!.data.versions[0]!.nodes[0]!;
    // A Copy · Files as-is writing its log to a folder, so the log end is used.
    const logged = (snap: ReturnType<typeof snapshot>, log: string) => {
      const n = snap.pipelines[0]!.data.versions[0]!.nodes[0]!;
      n.type = 'copy_files';
      n.config = { sourcePath: 'in', logTo: 'folder', logFolder: 'logs' };
      n.connectionIds!.log = log;
      return snap;
    };
    const withLog = logged(snapshot(src), logs.resourceId);
    expect(node.connectionIds).not.toHaveProperty('log');

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', withLog, 'sha1', 'main').refused).toBe(false);
    const tgtLogs = getConnectionByResourceId(tgt, 'local', logs.resourceId)!;
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const applied = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!;
    expect(applied.connectionIds!.log).toBe(tgtLogs.id);
    expect(applied.connectionIds!.log).not.toBe(logs.resourceId);

    const dangling = logged(snapshot(src), 'rid_not_here');
    expect(() => applyWorkspace(freshDb().db, 'local', dangling, 'sha1', 'main')).toThrow(
      /log connection "rid_not_here"/,
    );
  });

  it('M1 (#1104) — a dangling END refuses the apply, and the message names WHICH end', () => {
    const src = freshDb().db;
    const { incoming } = pairedSnapshot(src);
    // Tamper: the sink names a connection that is neither on the branch nor in
    // the target workspace. "node n1 references a connection that no longer
    // exists" is not actionable on a node that binds two of them.
    incoming.pipelines[0]!.data.versions[0]!.nodes[0]!.connectionIds!.sink = 'rid_not_here';

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      /sink connection "rid_not_here"/,
    );
    // Atomic, as every other refused ref is: nothing partial lands.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('M1 (#1104) — an end nulled by a portable export drops the pair WHOLE, never half-applied', () => {
    const src = freshDb().db;
    const { pipe, incoming } = pairedSnapshot(src);
    // The shape a PORTABLE export produces: the env-specific end nulled, the
    // other preserved. `NodeSchema.connectionIds` requires both ends, so a half
    // pair is unsavable — and inventing the missing end is the fail-open an
    // absent fact must never become.
    incoming.pipelines[0]!.data.versions[0]!.nodes[0]!.connectionIds!.sink = null;

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const node = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!;
    expect(node.connectionIds).toBeUndefined();
  });

  /** M3 (#1117) — a one-pipeline workspace whose only node ADDRESSES a source and
   * a sink dataset, plus the branch snapshot of it. */
  function datasetSnapshot(src: ReturnType<typeof freshDb>['db']) {
    const store = createConnection(src, {
      ownerId: 'local',
      name: 'Store',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const mk = (name: string) =>
      createDataset(src, {
        ownerId: 'local',
        name,
        connectionId: store.id,
        kind: 'table' as const,
        config: {},
        columns: [],
      });
    const source = mk('Src');
    const sink = mk('Snk');
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          datasetIds: { source: source.id, sink: sink.id },
          position: { x: 0, y: 0 },
        },
      ],
    });
    return { store, source, sink, pipe, incoming: snapshot(src) };
  }

  it('M3 (#1117) — remaps BOTH ends of a datasetIds pair to TARGET db ids', () => {
    const src = freshDb().db;
    const { source, sink, pipe, incoming } = datasetSnapshot(src);

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtSource = getDatasetByResourceId(tgt, 'local', source.resourceId)!;
    const tgtSink = getDatasetByResourceId(tgt, 'local', sink.resourceId)!;
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const node = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!;

    // Each end resolves to the TARGET row — and (the real hazard) NOT the
    // resourceId riding through untouched on a rest spread, which would be a DB
    // write of an address that resolves to nothing, with nothing thrown.
    expect(node.datasetIds).toEqual({ source: tgtSource.id, sink: tgtSink.id });
    expect(node.datasetIds!.source).not.toBe(source.resourceId);
    expect(node.datasetIds!.sink).not.toBe(sink.id);
  });

  it('#1144 — datasetParams ride with a remapped pair, and drop with a nulled one instead of refusing the apply', () => {
    const src = freshDb().db;
    const { pipe, incoming } = datasetSnapshot(src);
    const incomingNode = incoming.pipelines[0]!.data.versions[0]!.nodes[0]!;
    incomingNode.datasetParams = { source: { path: 'in.csv' } };

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!.datasetParams).toEqual({
      source: { path: 'in.csv' },
    });

    // A hand-edited null end unbinds the pair; its bindings go with it rather
    // than tripping the write gate's "datasetParams need datasetIds".
    incomingNode.datasetIds!.sink = null;
    const tgt2 = freshDb().db;
    expect(applyWorkspace(tgt2, 'local', incoming, 'sha1', 'main').refused).toBe(false);
    const node = getLatestPipelineVersion(
      tgt2,
      getPipelineByResourceId(tgt2, 'local', pipe.resourceId)!.id,
    )!.nodes[0]!;
    expect(node.datasetIds).toBeUndefined();
    expect(node.datasetParams).toBeUndefined();
  });

  it('M3 (#1117) — a dangling dataset END refuses the apply, naming WHICH end', () => {
    const src = freshDb().db;
    const { incoming } = datasetSnapshot(src);
    incoming.pipelines[0]!.data.versions[0]!.nodes[0]!.datasetIds!.sink = 'rid_not_here';

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      /sink dataset "rid_not_here"/,
    );
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  // M12 slice 1 (#1220) — the twin of the test below, and the pair of them IS the
  // distinction. `toDbRef` answers `undefined` for both "the ref was null" and
  // "there was no ref", so a single `sink !== undefined` test cannot tell a
  // stripped sink from a source-only node; the apply decides on the RAW field
  // before calling it. Null still drops whole (below); absent binds `{source}`.
  it('M12 (#1220) — a source-only pair APPLIES, remapped, and keeps no sink key', () => {
    const src = freshDb().db;
    const { source, pipe, incoming } = datasetSnapshot(src);
    delete incoming.pipelines[0]!.data.versions[0]!.nodes[0]!.datasetIds!.sink;

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtSource = getDatasetByResourceId(tgt, 'local', source.resourceId)!;
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const pair = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!.datasetIds;

    expect(pair).toEqual({ source: tgtSource.id });
    expect('sink' in pair!).toBe(false);
    // The source end is still REMAPPED, not passed through — a source-only pair
    // is not a bypass of the remap that makes the address resolve here.
    expect(pair!.source).not.toBe(source.resourceId);
  });

  it('#1600 C1q — a SINK-only pair beside an inline source applies, remapped, with the inline source intact', () => {
    const src = freshDb().db;
    const { sink, pipe, incoming } = datasetSnapshot(src);
    const node = incoming.pipelines[0]!.data.versions[0]!.nodes[0]!;
    delete node.datasetIds!.source;
    const inlineDatasets = {
      source: { kind: 'query' as const, config: { sql: 'SELECT 1 AS id' } },
    };
    node.inlineDatasets = inlineDatasets;

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtSink = getDatasetByResourceId(tgt, 'local', sink.resourceId)!;
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const tgtNode = getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!;
    expect(tgtNode.datasetIds).toEqual({ sink: tgtSink.id });
    expect('source' in tgtNode.datasetIds!).toBe(false);
    expect(tgtNode.inlineDatasets).toEqual(inlineDatasets);
  });

  // M12 slice 1 (#1220), found by review — `toDbRef` is a VALIDATION as much as a
  // lookup: it THROWS on a dangling literal and merely returns `undefined` on a
  // nulled ref. So the two ends must both be put through it before either end's
  // outcome is allowed to decide anything. Resolving the sink only when the
  // source survived would let a broken sink ref ride through unexamined whenever
  // the source happened to be nulled — a silent drop on a validation path this
  // codebase otherwise refuses loudly. The dangling-sink test above pairs it with
  // a VALID source, so only this combination catches it.
  it('M12 (#1220) — a dangling sink still refuses even when the SOURCE was nulled', () => {
    const src = freshDb().db;
    const { incoming } = datasetSnapshot(src);
    const node = incoming.pipelines[0]!.data.versions[0]!.nodes[0]!;
    node.datasetIds!.source = null;
    node.datasetIds!.sink = 'rid_not_here';

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      /sink dataset "rid_not_here"/,
    );
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('M3 (#1117) — a dataset end nulled by a portable export drops the pair WHOLE', () => {
    const src = freshDb().db;
    const { pipe, incoming } = datasetSnapshot(src);
    incoming.pipelines[0]!.data.versions[0]!.nodes[0]!.datasetIds!.sink = null;

    const tgt = freshDb().db;
    expect(applyWorkspace(tgt, 'local', incoming, 'sha1', 'main').refused).toBe(false);

    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(getLatestPipelineVersion(tgt, tgtPipe.id)!.nodes[0]!.datasetIds).toBeUndefined();
  });

  // The failure this pins is a REFUSAL of valid work, not a bad write, and it is
  // the one the obvious implementation causes: seed `datasetById` only from what
  // the dataset phase creates and a branch pipeline addressing a dataset that
  // lives ONLY in the target workspace throws, aborting the whole atomic import.
  //
  // The target is built to force a MINT. Applying the same branch twice does not
  // test this: the second apply finds the version unchanged, never mints, and so
  // never calls `remapNodeToDb` at all — a green test that exercises nothing.
  it('M3 (#1117) — resolves a dataset that exists in the TARGET but is not on the branch', () => {
    const src = freshDb().db;
    const { source, sink, pipe, incoming } = datasetSnapshot(src);

    // A target that already holds both datasets under the SAME resourceIds (its
    // own db ids), and no pipeline at all.
    const tgt = freshDb().db;
    const store = createConnection(tgt, {
      ownerId: 'local',
      name: 'Store',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const mkHeld = (name: string, resourceId: string) =>
      createDataset(
        tgt,
        {
          ownerId: 'local',
          name,
          connectionId: store.id,
          kind: 'table' as const,
          config: {},
          columns: [],
        },
        { resourceId },
      );
    const tgtSource = mkHeld('Src', source.resourceId);
    const tgtSink = mkHeld('Snk', sink.resourceId);

    // The branch carries the pipeline but NOT the datasets it addresses.
    const branchWithoutDatasets = { ...incoming, datasets: [] };
    expect(applyWorkspace(tgt, 'local', branchWithoutDatasets, 'sha1', 'main').refused).toBe(false);

    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const version = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(version.nodes[0]!.datasetIds).toEqual({
      source: tgtSource.id,
      sink: tgtSink.id,
    });
  });

  it('is idempotent: re-applying the same branch writes nothing new', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, baseVersion(pipe.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);

    const again = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(again.applied.every((a) => a.action === 'unchanged')).toBe(true);
    expect(listPipelines(tgt, 'local')).toHaveLength(1);
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);
  });

  it('a version-doc edit mints a NEW immutable version (the old one remains)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v1', type: 'string' }],
    });
    // Author a newer version, then reconcile the DB against its own latest branch
    // state after we roll the DB back to v1 — simplest: apply a snapshot taken
    // AFTER a second version into a fresh target that only has v1.
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);

    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v2', type: 'string' }],
    });
    const result = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');
    expect(result.applied.find((a) => a.kind === 'pipeline')?.action).toBe('updated');
    const versions = listPipelineVersions(tgt, tgtPipe.id);
    expect(versions).toHaveLength(2);
    expect(getLatestPipelineVersion(tgt, tgtPipe.id)!.outputs[0]!.name).toBe('v2');
  });

  it('a pure RENAME patches the name and mints no version', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'Old' });
    createPipelineVersion(db, baseVersion(pipe.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;

    updatePipeline(db, pipe.id, { name: 'New Name' });
    const result = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');

    expect(result.applied.find((a) => a.kind === 'pipeline')?.action).toBe('renamed');
    expect(getPipeline(tgt, tgtPipe.id)!.name).toBe('New Name');
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1); // no mint
  });

  it('a pure CONCURRENCY change patches the row and mints NO version (G2)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, baseVersion(pipe.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;

    updatePipeline(db, pipe.id, { concurrency: 3 });
    const result = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');

    expect(result.applied.find((a) => a.kind === 'pipeline')?.action).toBe('updated');
    expect(getPipeline(tgt, tgtPipe.id)!.concurrency).toBe(3);
    // The concurrency change must NOT manufacture a spurious immutable version.
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);
  });

  it('#1380 — a FOLDER move patches the row as `updated` and mints NO version; a new pipeline arrives filed', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, baseVersion(pipe.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(tgtPipe.folder).toBeNull();

    updatePipeline(db, pipe.id, { folder: 'Nightly' });
    const filed = createPipeline(db, { ownerId: 'local', name: 'Q', folder: 'Ops' });
    createPipelineVersion(db, baseVersion(filed.id));
    const result = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');

    const moved = result.applied.find(
      (a) => a.kind === 'pipeline' && a.resourceId === pipe.resourceId,
    );
    expect(moved?.action).toBe('updated');
    expect(getPipeline(tgt, tgtPipe.id)!.folder).toBe('Nightly');
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);
    expect(getPipelineByResourceId(tgt, 'local', filed.resourceId)!.folder).toBe('Ops');

    // ...and moving it back OUT is a real change too: the file loses the key.
    updatePipeline(db, pipe.id, { folder: null });
    applyWorkspace(tgt, 'local', snapshot(db), 'sha3', 'main');
    expect(getPipeline(tgt, tgtPipe.id)!.folder).toBeNull();
  });

  it('#1380 REFUSES a bad folder in a branch file on the CREATE path, writing nothing', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, baseVersion(pipe.id));
    const incoming = snapshot(src);
    incoming.pipelines[0]!.data.pipeline.folder = 'a/b';

    const tgt = freshDb().db;
    let thrown: unknown;
    try {
      applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    expect(paths).toContain(`pipeline ${incoming.pipelines[0]!.path}.folder`);
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('#1380 REFUSES a bad folder in a branch file on the UPDATE path, naming the file', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, baseVersion(pipe.id));
    const incoming = snapshot(db);
    incoming.pipelines[0]!.data.pipeline.folder = 'a/b';

    let thrown: unknown;
    try {
      applyWorkspace(db, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    expect(paths).toContain(`pipeline ${incoming.pipelines[0]!.path}.folder`);
    expect(getPipeline(db, pipe.id)!.folder).toBeNull();
  });

  it('RESTORES an archived pipeline whose file reappears, never a duplicate (spec note 1)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, baseVersion(pipe.id));
    const incoming = snapshot(db);
    archivePipeline(db, pipe.id);
    expect(getPipeline(db, pipe.id)!.archived).toBe(true);

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');

    const restored = result.applied.find((a) => a.kind === 'pipeline');
    expect(restored?.action).toBe('restored');
    // Un-archive ONLY — the version was already materialised, so nothing minted.
    expect(restored?.versionMinted).toBe(false);
    expect(getPipeline(db, pipe.id)!.archived).toBe(false);
    // No duplicate row under the same resourceId.
    expect(listPipelines(db, 'local').filter((p) => p.resourceId === pipe.resourceId)).toHaveLength(
      1,
    );
    // The already-materialised version is not re-minted (skip-if-present guard).
    expect(listPipelineVersions(db, pipe.id)).toHaveLength(1);
  });

  it('RESTORE also fails closed on a reused immutable version id with divergent content', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'orig', type: 'string' }],
    });
    const incoming = snapshot(db);
    archivePipeline(db, pipe.id);
    // Tamper the reappearing file: SAME version resourceId, different content —
    // the restore path must not silently drop the edit (the review's BLOCKING gap).
    incoming.pipelines[0]!.data.versions[0]!.outputs = [{ name: 'tampered', type: 'string' }];

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: the pipeline stays archived, nothing half-restored.
    expect(getPipeline(db, pipe.id)!.archived).toBe(true);
  });

  it('#672 — a RESTORE that also advances the version reports restored + versionMinted:true', () => {
    // src authors v1, then (after tgt has it archived) advances to v2.
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v1', type: 'string' }],
    });

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    archivePipeline(tgt, tgtPipe.id);
    expect(getPipeline(tgt, tgtPipe.id)!.archived).toBe(true);

    // A NEW immutable version (fresh resourceId, changed content) reappears while
    // the DB row is still archived — un-archive AND mint, both signalled.
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v2', type: 'string' }],
    });
    const result = applyWorkspace(tgt, 'local', snapshot(src), 'sha2', 'main');

    const applied = result.applied.find((a) => a.kind === 'pipeline');
    expect(applied?.action).toBe('restored');
    expect(applied?.versionMinted).toBe(true);
    expect(getPipeline(tgt, tgtPipe.id)!.archived).toBe(false);
    // Both versions now present in the restored pipeline (v1 kept, v2 minted).
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(2);
    expect(getLatestPipelineVersion(tgt, tgtPipe.id)!.outputs[0]!.name).toBe('v2');
  });

  it('#672 — versionMinted tracks the immutable-version mint independent of action', () => {
    // A fresh create carrying a version, a rename, and a connection in one apply.
    const src = freshDb().db;
    createConnection(src, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, baseVersion(pipe.id));

    const tgt = freshDb().db;
    const created = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    // created pipeline mints its first version; created connection never mints.
    expect(created.applied.find((a) => a.kind === 'pipeline')).toMatchObject({
      action: 'created',
      versionMinted: true,
    });
    expect(created.applied.find((a) => a.kind === 'connection')).toMatchObject({
      action: 'created',
      versionMinted: false,
    });

    // A pure rename patches the row, mints nothing → versionMinted:false.
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    updatePipeline(src, pipe.id, { name: 'P renamed' });
    const renamed = applyWorkspace(tgt, 'local', snapshot(src), 'sha2', 'main');
    expect(renamed.applied.find((a) => a.kind === 'pipeline')).toMatchObject({
      action: 'renamed',
      versionMinted: false,
    });
    expect(getPipeline(tgt, tgtPipe.id)!.name).toBe('P renamed');

    // A version-doc edit → updated + versionMinted:true.
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'x', type: 'string' }],
    });
    const updated = applyWorkspace(tgt, 'local', snapshot(src), 'sha3', 'main');
    expect(updated.applied.find((a) => a.kind === 'pipeline')).toMatchObject({
      action: 'updated',
      versionMinted: true,
    });

    // Re-applying the same branch → unchanged + versionMinted:false.
    const again = applyWorkspace(tgt, 'local', snapshot(src), 'sha3', 'main');
    expect(again.applied.every((a) => a.versionMinted === false)).toBe(true);
    expect(again.applied.every((a) => a.action === 'unchanged')).toBe(true);
  });

  it('ARCHIVES a DB pipeline absent from the branch and disables its dependent trigger', () => {
    const db = freshDb().db;
    const gone = createPipeline(db, { ownerId: 'local', name: 'Gone' });
    const version = createPipelineVersion(db, baseVersion(gone.id));
    const trig = createTrigger(db, triggerOn(version.id));

    const result = applyWorkspace(db, 'local', parseWorkspaceFiles([]), 'sha1', 'main');

    expect(result.archived).toHaveLength(1);
    expect(result.archived[0]!.resourceId).toBe(gone.resourceId);
    expect(result.archived[0]!.disabledTriggerIds).toContain(trig.id);
    expect(getPipeline(db, gone.id)!.archived).toBe(true);
    expect(listTriggers(db, { ownerId: 'local' }).find((t) => t.id === trig.id)!.enabled).toBe(
      false,
    );
  });

  it('#1477 — a description/annotations-only change applies as an update, and removing them clears them', () => {
    const db = freshDb().db;
    const conn = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');

    updateConnection(db, conn.id, { description: 'Feed', annotations: ['prod', 'finance'] });
    const r1 = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');
    expect(r1.applied.find((a) => a.kind === 'connection')?.action).toBe('updated');
    expect(getConnectionByResourceId(tgt, 'local', conn.resourceId)).toMatchObject({
      description: 'Feed',
      annotations: ['prod', 'finance'],
    });

    // The file now carries neither key: the branch says "none", so they clear.
    updateConnection(db, conn.id, { description: '', annotations: [] });
    const r2 = applyWorkspace(tgt, 'local', snapshot(db), 'sha3', 'main');
    expect(r2.applied.find((a) => a.kind === 'connection')?.action).toBe('updated');
    expect(getConnectionByResourceId(tgt, 'local', conn.resourceId)).toMatchObject({
      description: '',
      annotations: [],
    });

    // Unchanged afterwards: an empty DB value equals the absent key.
    const r3 = applyWorkspace(tgt, 'local', snapshot(db), 'sha4', 'main');
    expect(r3.applied.find((a) => a.kind === 'connection')?.action).toBe('unchanged');
  });

  it('#1477 — a hand-edited connection file with a padded annotation ABORTS the apply, attributed', () => {
    const db = freshDb().db;
    createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const files = serializeWorkspace(db, 'local').map((f) => {
      const env = JSON.parse(f.contents);
      if (env.kind !== 'connection') return f;
      env.data.annotations = [' prod'];
      return { ...f, contents: JSON.stringify(env) };
    });
    const tgt = freshDb().db;
    let refused: unknown;
    try {
      applyWorkspace(tgt, 'local', parseWorkspaceFiles(files), 'sha1', 'main');
    } catch (err) {
      refused = err;
    }
    // Re-pathed onto the file it came from (`attributedTo`), not a bare field.
    expect(refused).toBeInstanceOf(ZodError);
    const issue = (refused as ZodError).issues[0]!;
    expect(issue.path.slice(0, 1)).toEqual([expect.stringMatching(/^connection connections\//)]);
    expect(issue.path.slice(1)).toEqual(['annotations', 0]);
    expect(issue.message).toBe('an annotation cannot start or end with a space');
    expect(listConnections(tgt, 'local')).toHaveLength(0);
  });

  it('updates a connection content edit and a pure rename independently (G3)', () => {
    const db = freshDb().db;
    const conn = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { baseUrl: 'https://a' },
      secretRef: null,
    });
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(db), 'sha1', 'main');
    const tgtConn = getConnectionByResourceId(tgt, 'local', conn.resourceId)!;

    // A content edit (config) → 'updated', config carried over.
    updateConnection(db, conn.id, { config: { baseUrl: 'https://b' } });
    const r1 = applyWorkspace(tgt, 'local', snapshot(db), 'sha2', 'main');
    expect(r1.applied.find((a) => a.kind === 'connection')?.action).toBe('updated');
    expect(getConnectionByResourceId(tgt, 'local', conn.resourceId)!.config).toEqual({
      baseUrl: 'https://b',
    });

    // A pure rename → 'renamed', name changed, config untouched.
    updateConnection(db, conn.id, { name: 'Renamed' });
    const r2 = applyWorkspace(tgt, 'local', snapshot(db), 'sha3', 'main');
    expect(r2.applied.find((a) => a.kind === 'connection')?.action).toBe('renamed');
    const after = getConnectionByResourceId(tgt, 'local', conn.resourceId)!;
    expect(after.name).toBe('Renamed');
    expect(after.id).toBe(tgtConn.id); // same row, never re-created
  });

  it('ABORTS atomically when a call node references a version absent from branch and DB', () => {
    const src = freshDb().db;
    const child = createPipeline(src, { ownerId: 'local', name: 'Child' });
    const childV = createPipelineVersion(src, baseVersion(child.id));
    const parent = createPipeline(src, { ownerId: 'local', name: 'Parent' });
    createPipelineVersion(src, {
      ...baseVersion(parent.id),
      nodes: [
        {
          id: 'call1',
          type: 'call_pipeline',
          config: {},
          position: { x: 0, y: 0 },
          call: { pipelineVersionId: childV.id, params: {} },
        },
      ],
    });
    // Drop the child pipeline file (by its resourceId) — the parent's call ref
    // now dangles against both the branch and the empty target DB.
    const files = serializeWorkspace(src, 'local').filter(
      (f) => JSON.parse(f.contents).data.pipeline?.resourceId !== child.resourceId,
    );
    const incoming = parseWorkspaceFiles(files);

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: the parent row written before the bad ref is rolled back.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('REFUSES a branch that reuses an immutable version id with divergent content (no silent drop)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'orig', type: 'string' }],
    });
    const incoming = snapshot(db);
    // Tamper: keep the SAME version resourceId but change its content (a
    // hand-edit that did not mint a new version). The apply must not silently
    // skip the edit — it fails closed.
    incoming.pipelines[0]!.data.versions[0]!.outputs = [{ name: 'tampered', type: 'string' }];

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
  });

  // #963 — the ordinary collaborative loop: commit, keep authoring, then pull the
  // branch back. The branch still names the version it was serialized from, which
  // the workspace has since authored PAST. That version is untouched and
  // byte-identical to what is on the branch, so it is not a tamper — the old guard
  // compared against the pipeline's HEAD rather than against the row the branch's
  // version id actually names, and accused the operator of editing an immutable
  // row in place.
  it('ACCEPTS a branch naming a SUPERSEDED version this workspace already holds (no throw, no mint)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    const v1 = createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v1', type: 'string' }],
    });
    // The branch is serialized at V1 (what Commit pushed).
    const incoming = snapshot(db);
    // Then authoring continues: V2 becomes the head, V1 stays immutable.
    const v2 = createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v2', type: 'string' }],
    });

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');

    const applied = result.applied.find((a) => a.resourceId === pipe.resourceId)!;
    expect(applied.action).toBe('superseded');
    expect(applied.versionMinted).toBe(false);
    expect(result.refused).toBe(false);
    // Nothing written: V1 and V2 both stand, and the head has not moved.
    expect(listPipelineVersions(db, pipe.id).map((v) => v.id)).toEqual([v1.id, v2.id]);
    expect(getLatestPipelineVersion(db, pipe.id)!.id).toBe(v2.id);
  });

  // Unblocking the refusal above makes the rest of the apply reachable for the
  // first time in this shape, so pin what it does to a dependent trigger rather
  // than leaving it to be discovered. The branch owns trigger BINDINGS (they are
  // mutable rows, unlike versions), so importing a branch whose trigger pins V1
  // re-pins the DB trigger from V2 back to V1. That is the import doing what it
  // says — the resulting "trigger pinned below head" state is ordinary and
  // supported — but it is a real consequence of the #963 fix, not an accident.
  it('re-pins a dependent trigger to the branch version even when the pipeline is superseded', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    const v1 = createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v1', type: 'string' }],
    });
    const trig = createTrigger(db, triggerOn(v1.id));
    const incoming = snapshot(db);

    const v2 = createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v2', type: 'string' }],
    });
    updateTrigger(db, trig.id, { pipelineVersionId: v2.id });

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');

    expect(result.applied.find((a) => a.resourceId === pipe.resourceId)!.action).toBe('superseded');
    expect(getTrigger(db, trig.id)!.pipelineVersionId).toBe(v1.id);
  });

  // The benign case above must not become a hole for the tamper case it sits
  // beside: same version resourceId, DIFFERENT content is still a hand-edit of an
  // immutable row, whether or not the workspace has moved on since.
  it('still REFUSES a superseded version id whose branch content diverges from the row it names', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v1', type: 'string' }],
    });
    const incoming = snapshot(db);
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'v2', type: 'string' }],
    });
    incoming.pipelines[0]!.data.versions[0]!.outputs = [{ name: 'tampered', type: 'string' }];

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
  });

  // #1018 — the same collaborative loop, with one ordinary act in the middle: the
  // operator DELETED a connection an older version still references. That version
  // is immutable, so its node keeps naming a DB id that no longer resolves, and
  // `forwardRemapNode` deliberately keeps the unmapped id AS-IS. The branch file
  // meanwhile carries the connection's real `resourceId`, recorded when it still
  // existed. The two forms therefore differ for a reason that is not a hand-edit,
  // and the pre-#1018 guard reported it as one — wedging every future pull with an
  // accusation the operator could neither act on nor undo.
  it('#1018 — ACCEPTS a branch whose stored version references a DELETED connection', () => {
    const db = freshDb().db;
    const conn = createConnection(db, {
      ownerId: 'local',
      name: 'My Conn',
      kind: 'http',
      config: { baseUrl: 'https://x' },
      secretRef: null,
    });
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    const v1 = createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: conn.id,
          position: { x: 0, y: 0 },
        },
      ],
    });
    // The branch is committed while the connection still exists.
    const incoming = snapshot(db);

    // Then the two ordinary acts: delete the connection, author past it.
    deleteConnection(db, conn.id);
    const v2 = createPipelineVersion(db, baseVersion(pipe.id));

    // NOTE for the reader: the branch snapshot was taken while the connection
    // existed, so it still carries that connection's FILE, and the apply's
    // ordinary connection loop RE-CREATES it — same `resourceId`, a NEW DB id.
    // That does not soften what this test proves: `connRidByDbId` is snapshotted
    // before that loop, and the stored version names the OLD id either way, so
    // the ref stays undecidable. It is stated because "deleted connection"
    // should not be read as a claim that a delete survives a re-import — by
    // pre-existing design, git never syncs connection deletion at all.

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');

    expect(result.refused).toBe(false);
    const applied = result.applied.find((a) => a.resourceId === pipe.resourceId)!;
    // The workspace HAS authored past the version the branch names, and nothing is
    // written for it — the ordinary superseded outcome.
    expect(applied.action).toBe('superseded');
    expect(applied.versionMinted).toBe(false);
    // ...but say so: one node's stored ref could not be expressed in
    // resourceId-space, so byte-identity was not proved, only "differs nowhere we
    // can decide". Never manufactured as a clean comparison.
    expect(applied.versionContentUnverified).toBe(true);
    expect(listPipelineVersions(db, pipe.id).map((v) => v.id)).toEqual([v1.id, v2.id]);
  });

  // The masking above is per-NODE-REF, not per-version: an undecidable connection
  // ref must not buy an amnesty for the rest of the doc. A hand-edit to any other
  // field of the same version is still a hand-edit of an immutable row.
  it('#1018 — still REFUSES a hand-edit elsewhere in a version with a deleted connection', () => {
    const db = freshDb().db;
    const conn = createConnection(db, {
      ownerId: 'local',
      name: 'My Conn',
      kind: 'http',
      config: { baseUrl: 'https://x' },
      secretRef: null,
    });
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'orig', type: 'string' }],
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: conn.id,
          position: { x: 0, y: 0 },
        },
      ],
    });
    const incoming = snapshot(db);
    deleteConnection(db, conn.id);
    createPipelineVersion(db, baseVersion(pipe.id));
    incoming.pipelines[0]!.data.versions[0]!.outputs = [{ name: 'tampered', type: 'string' }];

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
  });

  // A `${}` connection ref is portable ALREADY — it is carried verbatim in both
  // directions and never consults the reverse map, so it can never be
  // "unresolvable". If it tripped the mask it would silently exempt every
  // dynamically-bound node from the tamper guard.
  it('#1018 — a ${} connection ref is not undecidable: the version compares cleanly', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      params: [{ name: 'conn', type: 'string', required: true }],
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: '${params.conn}',
          position: { x: 0, y: 0 },
        },
      ],
    });
    const incoming = snapshot(db);
    createPipelineVersion(db, baseVersion(pipe.id));

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');

    const applied = result.applied.find((a) => a.resourceId === pipe.resourceId)!;
    expect(applied.action).toBe('superseded');
    expect(applied.versionContentUnverified).toBe(false);
  });

  // Version resourceIds are globally unique by construction, so a branch file for
  // pipeline B claiming A's version id is corrupt however similar the content is.
  // The content form scrubs `resourceId`/`version`, so "same content, different
  // owner" is reachable — and the pre-#963 guard missed it entirely, because it
  // only ever fired when the content differed from B's own head.
  it('REFUSES a branch whose version id belongs to a DIFFERENT existing pipeline (identical content)', () => {
    const db = freshDb().db;
    const a = createPipeline(db, { ownerId: 'local', name: 'A' });
    const aV = createPipelineVersion(db, baseVersion(a.id));
    const b = createPipeline(db, { ownerId: 'local', name: 'B' });
    createPipelineVersion(db, baseVersion(b.id));

    const incoming = snapshot(db);
    const bFile = incoming.pipelines.find((p) => p.resourceId === b.resourceId)!;
    bFile.data.versions[0]!.resourceId = aV.resourceId;
    // Drop A's own file so the intra-batch duplicate guard (two branch files
    // claiming one version id) cannot fire first — the claim under test is B
    // alone reusing an id owned by A in the DB.
    incoming.pipelines = incoming.pipelines.filter((p) => p.resourceId !== a.resourceId);

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
  });

  it('REFUSES a NEW pipeline whose version reuses an existing version id (create-path fail-open)', () => {
    const db = freshDb().db;
    const a = createPipeline(db, { ownerId: 'local', name: 'A' });
    const aV = createPipelineVersion(db, baseVersion(a.id));

    // A branch describing a NEW pipeline B whose version reuses A's version
    // resourceId (globally unique by construction) — a corrupt/hand-crafted
    // branch. The create path must fail closed, not create a version-less shell.
    const src = freshDb().db;
    const b = createPipeline(src, { ownerId: 'local', name: 'B' });
    createPipelineVersion(src, baseVersion(b.id));
    const incoming = snapshot(src);
    incoming.pipelines[0]!.data.versions[0]!.resourceId = aV.resourceId;

    expect(() => applyWorkspace(db, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: B was never created (and A untouched).
    expect(listPipelines(db, 'local').map((p) => p.name)).toEqual(['A']);
  });

  it('REFUSES a branch where two pipelines share a version resourceId (intra-batch dup)', () => {
    const src = freshDb().db;
    const a = createPipeline(src, { ownerId: 'local', name: 'A' });
    createPipelineVersion(src, baseVersion(a.id));
    const b = createPipeline(src, { ownerId: 'local', name: 'B' });
    const bV = createPipelineVersion(src, baseVersion(b.id));
    const incoming = snapshot(src);
    // Force A's file to claim B's version resourceId — two NEW pipelines in one
    // batch sharing a version id would otherwise both mint and mis-wire refs.
    const aFile = incoming.pipelines.find((p) => p.resourceId === a.resourceId)!;
    aFile.data.versions[0]!.resourceId = bV.resourceId;

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: neither pipeline was created.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('REFUSES the whole import (nothing written) when the branch has any parse diagnostic', () => {
    const db = freshDb().db;
    const incoming = parseWorkspaceFiles([
      { path: 'pipelines/x.json', contents: 'not valid json{' },
    ]);
    expect(incoming.diagnostics.length).toBeGreaterThan(0);

    const result = applyWorkspace(db, 'local', incoming, 'sha1', 'main');
    expect(result.refused).toBe(true);
    expect(result.applied).toHaveLength(0);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(listPipelines(db, 'local')).toHaveLength(0);
  });

  it('APPLIES a trigger from a branch (#3 G5c-2), preserving resourceId + remapping the binding', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');

    // Triggers are no longer deferred — they land in `applied`, deferred is empty.
    expect(result.deferred).toHaveLength(0);
    const appliedTrig = result.applied.find((a) => a.kind === 'trigger');
    expect(appliedTrig?.action).toBe('created');
    expect(appliedTrig?.versionMinted).toBe(false); // triggers have no versions

    const tgtTrig = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId);
    expect(tgtTrig).not.toBeNull();
    // resourceId preserved (a re-pull recognises the same trigger).
    expect(tgtTrig!.resourceId).toBe(srcTrig.resourceId);
    // The binding is remapped to the TARGET version's DB id — not the source id,
    // not the resourceId.
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const tgtVersion = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(tgtTrig!.pipelineVersionId).toBe(tgtVersion.id);
    expect(tgtTrig!.pipelineVersionId).not.toBe(version.id);
    // A resolved binding preserves the authored `enabled`.
    expect(tgtTrig!.enabled).toBe(true);
  });

  it('is idempotent for triggers: re-applying writes nothing new', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(listTriggers(tgt, { ownerId: 'local' })).toHaveLength(1);

    const again = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
    expect(listTriggers(tgt, { ownerId: 'local' })).toHaveLength(1);
  });

  it('a trigger CONTENT edit → updated; a pure RENAME → renamed', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, triggerOn(version.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    const tgtTrig0 = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;

    // A content edit (schedule) → 'updated', schedule carried over, binding kept.
    updateTrigger(src, srcTrig.id, { schedule: '0 5 * * *' });
    const r1 = applyWorkspace(tgt, 'local', snapshot(src), 'sha2', 'main');
    expect(r1.applied.find((a) => a.kind === 'trigger')?.action).toBe('updated');
    const afterEdit = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;
    expect(afterEdit.schedule).toBe('0 5 * * *');
    expect(afterEdit.id).toBe(tgtTrig0.id); // same row, never re-created

    // A pure rename → 'renamed', name changed, schedule untouched.
    updateTrigger(src, srcTrig.id, { name: 'Renamed Trigger' });
    const r2 = applyWorkspace(tgt, 'local', snapshot(src), 'sha3', 'main');
    expect(r2.applied.find((a) => a.kind === 'trigger')?.action).toBe('renamed');
    const afterRename = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;
    expect(afterRename.name).toBe('Renamed Trigger');
    expect(afterRename.schedule).toBe('0 5 * * *');
  });

  it('an UNRESOLVED literal binding reconciles to null + force-disables (G7 belt)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);
    // Tamper: the trigger binds a literal version resourceId absent from branch + DB.
    incoming.triggers[0]!.data.pipelineVersionId = 'res_nonexistent';

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(result.refused).toBe(false);
    const tgtTrig = listTriggers(tgt, { ownerId: 'local' })[0]!;
    // Unbound (null) — NOT an aborted apply (that is the node-ref hard-abort).
    expect(tgtTrig.pipelineVersionId).toBeNull();
    // Belt-and-braces: an unbound trigger is force-disabled.
    expect(tgtTrig.enabled).toBe(false);
  });

  /**
   * #1091 — the strict write gate refuses a corrupt branch trigger, and the
   * refusal now says WHICH FILE carried it.
   *
   * `concurrency: {policy:'parallel'}` with no `max` is the reachable case:
   * `ConcurrencySchema` (the STORED shape) accepts it, so it survives serialize
   * and parse, while `ConcurrencyWriteSchema` — which only `NewTriggerSchema`
   * applies — refuses it as an unbounded fan-out footgun. A hand-edited branch
   * is exactly how one arrives.
   *
   * The thrown error stays a `ZodError` on purpose: `registerErrorHandler`
   * answers it `400 validation_error` WITH the failing PATHS — one per offending
   * field — whereas `WorkspaceApplyError` answers a 409 carrying one prose
   * message (#1110 gave it that branch; it was a message-less 500 when this test
   * was written). A per-field path list is strictly more actionable for a schema
   * refusal, so the choice survives the fix. See `gateTriggerWrite`'s docblock.
   */
  it('#1091 REFUSES a corrupt branch trigger on the CREATE path, naming the file', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);
    incoming.triggers[0]!.data.concurrency = { policy: 'parallel' };

    const tgt = freshDb().db;
    let thrown: unknown;
    try {
      applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    // Attribution: the operator is told which branch file to fix, and the
    // original field path is still there behind it.
    expect(paths).toContain(`trigger ${incoming.triggers[0]!.path}.concurrency.max`);
    // Atomic: nothing from this branch was written.
    expect(listTriggers(tgt, { ownerId: 'local' })).toHaveLength(0);
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  it('#1091 REFUSES a corrupt branch trigger on the UPDATE path, leaving the row untouched', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(db, baseVersion(pipe.id));
    const trig = createTrigger(db, triggerOn(version.id));
    const incoming = snapshot(db);
    // A content edit (so the apply takes the `updated` branch) PLUS the corrupt
    // concurrency the lenient `TriggerSchema` behind `updateTrigger` would let
    // through — which is the hole this gate exists to close.
    incoming.triggers[0]!.data.schedule = '0 5 * * *';
    incoming.triggers[0]!.data.concurrency = { policy: 'parallel' };

    let thrown: unknown;
    try {
      applyWorkspace(db, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    expect((thrown as ZodError).issues.map((i) => i.path.join('.'))).toContain(
      `trigger ${incoming.triggers[0]!.path}.concurrency.max`,
    );
    const after = getTrigger(db, trig.id)!;
    expect(after.schedule).toBe('0 2 * * *');
    expect(after.concurrency).toEqual({ policy: 'skip_if_running' });
  });

  it('an authored NULL binding with enabled:true is force-disabled (finding 1)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);
    // A branch trigger that is unbound (null) yet authored enabled:true — a
    // nonsensical inert state the apply must not persist as enabled.
    incoming.triggers[0]!.data.pipelineVersionId = null;
    incoming.triggers[0]!.data.enabled = true;

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    const tgtTrig = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(tgtTrig.pipelineVersionId).toBeNull();
    expect(tgtTrig.enabled).toBe(false);
  });

  it('a hand-crafted ${} trigger binding reconciles to unbound + disabled (FK, never dynamic)', () => {
    // A trigger's pipelineVersionId is a FOREIGN KEY (unlike a node call ref), so
    // a `${}` value could never be stored. One arriving on a hand-edited branch
    // must reconcile to unbound + disabled, NOT FK-crash the insert.
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);
    incoming.triggers[0]!.data.pipelineVersionId = '${trigger.version}';
    incoming.triggers[0]!.data.enabled = true;

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(result.refused).toBe(false); // reconciled, not refused
    const tgtTrig = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(tgtTrig.pipelineVersionId).toBeNull();
    expect(tgtTrig.enabled).toBe(false);
  });

  it('#3 G7: an unresolvable-bound trigger re-imported is now idempotent (unchanged, no churn)', () => {
    // A trigger authored enabled+bound to a version ABSENT from this workspace:
    // the first apply reconciles it to (null, disabled) — the "absent → disabled"
    // charter. A SECOND import of the SAME branch must now classify `unchanged`:
    // the resolved-space content compare normalizes the branch's dangling binding
    // to (null, disabled) too, matching the persisted DB row. (Was a DOCUMENTED
    // perpetual-`update` non-idempotency until G7.)
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);
    // The binding is a literal version resourceId absent from the TARGET workspace.
    incoming.triggers[0]!.data.pipelineVersionId = 'res_absent';

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    const first = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(first.pipelineVersionId).toBeNull();
    expect(first.enabled).toBe(false);

    const again = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
  });

  it('#3 G7: a trigger bound to a NON-LATEST but still-existing owned version stays bound + unchanged', () => {
    // serialize emits only the latest version per pipeline, but the resolution
    // domain is ALL owned versions — so a trigger pinned to an OLDER owned version
    // resolves and stays bound; it is NOT over-disabled. Only a truly ABSENT
    // version disables. (Regression guard for the resolved-space normalization.)
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const v1 = createPipelineVersion(src, baseVersion(pipe.id));
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'o', type: 'string' }], // v2 — a newer, distinct version
    });
    createTrigger(src, triggerOn(v1.id)); // pinned to the OLDER version
    const incoming = snapshot(src);
    expect(incoming.triggers[0]!.data.pipelineVersionId).toBe(v1.resourceId);

    // Reconcile the DB against its own branch (a re-pull): the v1 binding survives.
    const result = applyWorkspace(src, 'local', incoming, 'sha1', 'main');
    expect(result.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
    const t = listTriggers(src, { ownerId: 'local' })[0]!;
    expect(t.pipelineVersionId).toBe(v1.id); // still bound to v1, NOT disabled
    expect(t.enabled).toBe(true);
  });

  it('binds a trigger to a co-created pipeline version minted in the SAME apply', () => {
    // The trigger's binding resolves only AFTER the version mint loop runs — the
    // ordering guarantee (triggers applied after mints).
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, triggerOn(version.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db; // pipeline AND trigger are both fresh creates here
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(result.refused).toBe(false);
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const tgtVersion = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    const tgtTrig = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(tgtTrig.pipelineVersionId).toBe(tgtVersion.id);
  });

  it('REFUSES + rolls back when a non-tumbling trigger binds ${trigger.windowStart}', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, {
      ...triggerOn(version.id),
      mode: 'schedule',
      params: { win: '${trigger.windowStart}' }, // window binding on a NON-tumbling trigger
    });
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: the pipeline the loop created BEFORE the trigger is rolled back.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
    expect(listTriggers(tgt, { ownerId: 'local' })).toHaveLength(0);
  });

  it('round-trips an EVENT-mode trigger (create then unchanged), event subscription intact', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, {
      ...triggerOn(version.id),
      mode: 'event',
      schedule: null,
      event: { name: 'order.created' },
    });
    const tgt = freshDb().db;
    const created = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(created.applied.find((a) => a.kind === 'trigger')?.action).toBe('created');
    const tgtTrig = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;
    expect(tgtTrig.mode).toBe('event');
    expect(tgtTrig.event).toEqual({ name: 'order.created' });

    // Re-applying the same branch → unchanged (idempotent for event triggers too).
    const again = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
  });

  it('IDEMPOTENT (#674 RESOLVED, G8b): a webhook trigger created cross-workspace re-classifies unchanged', () => {
    // The source's secret serializes to a public `{}`; the target create forces
    // webhook null (no secret to reconstruct), so the target serializes null.
    // `triggerContentForm` now collapses the empty webhook `{}` to null (#674 —
    // secret-PRESENCE is LOCAL readiness state, not authoring content), so `{}`
    // and null compare EQUAL and the trigger no longer churns `update` on every
    // import while the operator has not re-provisioned the secret.
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    createTrigger(src, {
      ownerId: 'local',
      name: 'Hook',
      pipelineVersionId: version.id,
      params: {},
      mode: 'webhook',
      schedule: null,
      webhook: { secretRef: 'src_only_secret' },
      concurrency: { policy: 'queue' },
      runWindows: null,
      enabled: true,
    });

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main'); // cross-workspace CREATE
    // The target trigger has no secret (never imported).
    const t = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(t.webhook).toBeNull();
    // Re-import the SAME branch → `unchanged` (#674 fixed — no perpetual churn).
    const again = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(again.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
  });

  it('forces event null off event-mode and window null off tumbling-mode (import.ts parity)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    // A schedule trigger carrying a stray `event` subscription AND a stray
    // `window` geometry — both mode-inconsistent; the apply must null both.
    createTrigger(src, {
      ...triggerOn(version.id),
      mode: 'schedule',
      event: { name: 'stray' },
      window: { frequency: 'hour', interval: 1, startTime: '2026-01-01T00:00:00.000Z' },
    });
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    const tgtTrig = listTriggers(tgt, { ownerId: 'local' })[0]!;
    expect(tgtTrig.event).toBeNull();
    expect(tgtTrig.window).toBeNull();
  });

  it('a webhook trigger round-trips UNCHANGED and never drops its local secret', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(db, baseVersion(pipe.id));
    const trig = createTrigger(db, {
      ownerId: 'local',
      name: 'Hook',
      pipelineVersionId: version.id,
      params: {},
      mode: 'webhook',
      schedule: null,
      webhook: { secretRef: 'secret_stays_local' },
      concurrency: { policy: 'queue' },
      runWindows: null,
      enabled: true,
    });

    // Same-workspace round-trip: the existing row already holds the secret, so
    // the serialized public `{}` equals both sides → unchanged, secret intact.
    const result = applyWorkspace(db, 'local', snapshot(db), 'sha1', 'main');
    expect(result.applied.find((a) => a.kind === 'trigger')?.action).toBe('unchanged');
    expect(getTrigger(db, trig.id)!.webhook).toEqual({ secretRef: 'secret_stays_local' });
  });

  it('UPDATE preserves the existing webhook secret across a content edit that stays webhook-mode', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, {
      ownerId: 'local',
      name: 'Hook',
      pipelineVersionId: version.id,
      params: {},
      mode: 'webhook',
      schedule: null,
      webhook: { secretRef: 'src_secret' },
      concurrency: { policy: 'queue' },
      runWindows: null,
      enabled: true,
    });
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    // Provision a DIFFERENT local secret on the target (the collaborator's own).
    const tgtTrig = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;
    updateTrigger(tgt, tgtTrig.id, { webhook: { secretRef: 'tgt_local_secret' } });

    // A content edit on the source (rename is not enough — change concurrency).
    updateTrigger(src, srcTrig.id, { concurrency: { policy: 'skip_if_running' } });
    const r = applyWorkspace(tgt, 'local', snapshot(src), 'sha2', 'main');
    expect(r.applied.find((a) => a.kind === 'trigger')?.action).toBe('updated');
    const after = getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!;
    // The content edit applied...
    expect(after.concurrency.policy).toBe('skip_if_running');
    // ...but the TARGET's local secret is untouched (never overwritten by the branch).
    expect(after.webhook).toEqual({ secretRef: 'tgt_local_secret' });
  });

  it('REFUSES an UPDATE whose resolved write violates a write-boundary rule (parallel⇒max)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, triggerOn(version.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');

    // A hand-edited branch update carrying a write-invalid concurrency (parallel
    // with no `max`). The lenient `updateTrigger` would persist it silently; the
    // apply's `NewTriggerSchema` gate must refuse it, symmetric with create.
    const incoming = snapshot(src);
    incoming.triggers[0]!.data.name = 'Edited'; // force a content change → update path
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (incoming.triggers[0]!.data.concurrency as any) = { policy: 'parallel' };

    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha2', 'main')).toThrow();
    // Atomic: the target trigger keeps its original (valid) concurrency.
    expect(getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!.concurrency.policy).toBe(
      'skip_if_running',
    );
  });

  it('REFUSES an UPDATE carrying a run window the scheduler could never open (#1090)', () => {
    // Symmetric with the concurrency case above, and it matters MORE here: a
    // trigger whose window cannot be parsed does not fail loudly at fire time,
    // it simply never fires. `TriggerExportDataSchema` derives from the LENIENT
    // read shape, so such a window exports cleanly from a legacy workspace —
    // the apply's `NewTriggerSchema` gate is where it must be caught, rather
    // than laundered into the target.
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const version = createPipelineVersion(src, baseVersion(pipe.id));
    const srcTrig = createTrigger(src, triggerOn(version.id));
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');

    const incoming = snapshot(src);
    incoming.triggers[0]!.data.name = 'Edited'; // force a content change → update path
    incoming.triggers[0]!.data.runWindows = [{ start: '9am', end: '5pm' }];

    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha2', 'main')).toThrow();
    // Atomic: the target trigger keeps its original (unrestricted) windows.
    expect(getTriggerByResourceId(tgt, 'local', srcTrig.resourceId)!.runWindows).toBeNull();
  });

  it('ABORTS atomically (nothing written) when a node references an absent connection', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: conn.id,
          position: { x: 0, y: 0 },
        },
      ],
    });
    // Drop the connection file — the node's connection ref now dangles.
    const files = serializeWorkspace(src, 'local').filter(
      (f) => !f.path.startsWith('connections/'),
    );
    const incoming = parseWorkspaceFiles(files);

    const tgt = freshDb().db;
    expect(() => applyWorkspace(tgt, 'local', incoming, 'sha1', 'main')).toThrow(
      WorkspaceApplyError,
    );
    // Atomic: the pipeline the loop created BEFORE hitting the bad ref is rolled back.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
    expect(listConnections(tgt, 'local')).toHaveLength(0);
  });

  it('orders co-created call_pipeline chains topologically (callee minted before caller)', () => {
    const src = freshDb().db;
    // Parent is created FIRST, so its file sorts before the child's — a forward
    // reference the apply must reorder.
    const parent = createPipeline(src, { ownerId: 'local', name: 'Parent' });
    const child = createPipeline(src, { ownerId: 'local', name: 'Child' });
    const childV = createPipelineVersion(src, baseVersion(child.id));
    createPipelineVersion(src, {
      ...baseVersion(parent.id),
      nodes: [
        {
          id: 'call1',
          type: 'call_pipeline',
          config: {},
          position: { x: 0, y: 0 },
          call: { pipelineVersionId: childV.id, params: {} },
        },
      ],
    });
    // Force the parent's file AHEAD of the child's so the call ref is a genuine
    // FORWARD reference the apply must reorder (topo), independent of serialize's
    // natural file order.
    const files = serializeWorkspace(src, 'local');
    const pipelineRid = (f: { contents: string }): string =>
      JSON.parse(f.contents).data.pipeline.resourceId;
    const parentFile = files.find(
      (f) => f.path.startsWith('pipelines/') && pipelineRid(f) === parent.resourceId,
    )!;
    const childFile = files.find(
      (f) => f.path.startsWith('pipelines/') && pipelineRid(f) === child.resourceId,
    )!;
    const incoming = parseWorkspaceFiles([parentFile, childFile]);
    expect(incoming.pipelines[0]!.resourceId).toBe(parent.resourceId);

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(result.refused).toBe(false);

    const tgtParent = getPipelineByResourceId(tgt, 'local', parent.resourceId)!;
    const tgtChild = getPipelineByResourceId(tgt, 'local', child.resourceId)!;
    const tgtChildV = getLatestPipelineVersion(tgt, tgtChild.id)!;
    const tgtParentV = getLatestPipelineVersion(tgt, tgtParent.id)!;
    // The parent's call node is remapped to the TARGET child version's DB id.
    expect(tgtParentV.nodes[0]!.call!.pipelineVersionId).toBe(tgtChildV.id);
  });
});

describe('applyWorkspace — #3 G6b git provenance on minted versions', () => {
  it('stamps source commit / branch / file path / blob sha on a minted version', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'Prov' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      params: [{ name: 'p', type: 'string', required: false }],
    });
    const incoming = gitSnapshot(src);
    const filePath = incoming.pipelines[0]!.path;

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', incoming, 'commit-abc', 'feature/x');
    expect(result.refused).toBe(false);

    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const minted = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(minted.sourceCommit).toBe('commit-abc');
    expect(minted.sourceBranch).toBe('feature/x');
    expect(minted.sourceFilePath).toBe(filePath);
    expect(minted.sourceBlobSha).toBe(blobShaFor(filePath));
  });

  it('tolerates a null branch — stamps sourceBranch:null without error (defensive: prod always passes collabBranch)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'NullBranch' });
    createPipelineVersion(src, baseVersion(pipe.id));

    const tgt = freshDb().db;
    const result = applyWorkspace(tgt, 'local', gitSnapshot(src), 'commit-abc', null);
    expect(result.refused).toBe(false);
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    const minted = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(minted.sourceBranch).toBeNull();
    // The other three are still stamped from the (non-null) import context.
    expect(minted.sourceCommit).toBe('commit-abc');
    expect(minted.sourceBlobSha).toBe(blobShaFor(minted.sourceFilePath!));
  });

  it('leaves provenance null on a NON-git mint (the create route funnels through createPipelineVersion with no opts)', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'DbAuthored' });
    const v = createPipelineVersion(db, baseVersion(pipe.id));
    expect(v.sourceCommit).toBeNull();
    expect(v.sourceBranch).toBeNull();
    expect(v.sourceFilePath).toBeNull();
    expect(v.sourceBlobSha).toBeNull();
    // The re-read (not the create response) confirms the columns persisted null.
    const reread = getLatestPipelineVersion(db, pipe.id)!;
    expect(reread.sourceCommit).toBeNull();
    expect(reread.sourceBlobSha).toBeNull();
  });

  it('CHURN GUARD — a re-import of identical content at a NEW commit/blob mints nothing and never re-stamps the immutable first provenance', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'Stable' });
    createPipelineVersion(src, baseVersion(pipe.id));
    const first = gitSnapshot(src);
    const filePath = first.pipelines[0]!.path;

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', first, 'commit-1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);
    const v1 = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(v1.sourceCommit).toBe('commit-1');
    expect(v1.sourceBlobSha).toBe(blobShaFor(filePath));

    // SAME authoring content, but the branch moved: a new commit AND a new blob
    // sha for the (byte-identical) file. Provenance is machine-local derived
    // state, excluded from the content form (VERSION_VOLATILE) + never serialized
    // (PipelineVersionExportSchema) — so this MUST be a no-op: no new version, and
    // the immutable v1 keeps its ORIGINAL provenance (the no-update trigger would
    // abort a re-stamp anyway).
    const second: ParsedWorkspace = {
      ...first,
      pipelines: first.pipelines.map((p) => ({ ...p, blobSha: `blob2-${p.path}` })),
    };
    const result = applyWorkspace(tgt, 'local', second, 'commit-2', 'main');
    expect(result.applied).toEqual([
      expect.objectContaining({
        resourceId: tgtPipe.resourceId,
        action: 'unchanged',
        versionMinted: false,
      }),
    ]);
    expect(listPipelineVersions(tgt, tgtPipe.id)).toHaveLength(1);
    const still = getLatestPipelineVersion(tgt, tgtPipe.id)!;
    expect(still.id).toBe(v1.id);
    expect(still.sourceCommit).toBe('commit-1');
    expect(still.sourceBlobSha).toBe(blobShaFor(filePath));
  });

  it('does NOT serialize provenance into the committed workspace files (re-serialize is byte-stable)', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'NoLeak' });
    createPipelineVersion(src, baseVersion(pipe.id));

    // Import a version so it carries real provenance in the DB...
    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', gitSnapshot(src), 'commit-1', 'main');
    const tgtPipe = getPipelineByResourceId(tgt, 'local', pipe.resourceId)!;
    expect(getLatestPipelineVersion(tgt, tgtPipe.id)!.sourceCommit).toBe('commit-1');

    // ...then serialize the target: the file bytes must not mention provenance
    // (it would leak the local commit + make the file's own blob sha
    // self-referential — the churn loop the exclusion prevents).
    const files = serializeWorkspace(tgt, 'local');
    const pipelineFile = files.find((f) => f.path.startsWith('pipelines/'))!;
    expect(pipelineFile.contents).not.toContain('sourceCommit');
    expect(pipelineFile.contents).not.toContain('sourceBlobSha');
    expect(pipelineFile.contents).not.toContain('commit-1');
  });
});

/**
 * #3 G8b-3 — the git-import connection-readiness gate. The import write-path
 * (`applyWorkspace`) creates/updates connections + triggers OUTSIDE the HTTP
 * routes, so it bypasses the G8b-1 enable-time gate (routes/triggers.ts) and the
 * G8b-2 reverse gate (routes/connections.ts). This closes both holes:
 *  - FORWARD: a branch trigger bound to a version whose connection is unready
 *    (secret never in git → `needs_secret`) imports `enabled:false` (spec 120-123
 *    "imports disabled"), not a route-style refusal — mirroring the unbound force.
 *  - REVERSE: an import that leaves a connection unready disables its pre-existing
 *    DB (non-branch) dependent enabled triggers, mirroring G8b-2.
 */
const llmNode = (id: string, connectionId: string): NewPipelineVersion['nodes'][number] => ({
  id,
  type: 'llm_call',
  config: { prompt: 'p' },
  connectionId,
  position: { x: 0, y: 0 },
});

describe('applyWorkspace connection-readiness gate (#3 G8b-3)', () => {
  it('FORWARD: an imported enabled trigger bound to a needs-secret connection lands disabled (binding preserved)', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'AI',
      kind: 'anthropic_api', // secret-requiring; import strips secretRef → needs_secret
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(src, triggerOn(v.id)); // enabled: true

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');

    const tgtTrig = getTriggerByResourceId(tgt, 'local', trig.resourceId)!;
    expect(tgtTrig.enabled).toBe(false);
    // The binding is PRESERVED — the version is bound, merely unready (contrast the
    // unbound force, which nulls the binding).
    const tgtV = getLatestPipelineVersion(
      tgt,
      getPipelineByResourceId(tgt, 'local', pipe.resourceId)!.id,
    )!;
    expect(tgtTrig.pipelineVersionId).toBe(tgtV.id);
  });

  it('FORWARD idempotent: re-importing an unready-connection branch leaves the trigger unchanged + disabled (no churn)', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'AI',
      kind: 'anthropic_api',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(src, triggerOn(v.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    const first = getTriggerByResourceId(tgt, 'local', trig.resourceId)!;

    const again = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(again.applied.filter((a) => a.kind === 'trigger').map((a) => a.action)).toEqual([
      'unchanged',
    ]);
    const second = getTriggerByResourceId(tgt, 'local', trig.resourceId)!;
    expect(second.enabled).toBe(false);
    expect(second.updatedAt).toBe(first.updatedAt); // no rewrite
  });

  it('FORWARD re-enable: once the secret is supplied locally, re-importing re-enables the trigger', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'AI',
      kind: 'anthropic_api',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(src, triggerOn(v.id));
    const incoming = snapshot(src);

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(getTriggerByResourceId(tgt, 'local', trig.resourceId)!.enabled).toBe(false);

    // Supply the secret into the local store → the connection becomes ready.
    createSecret(tgt, { ref: 'secref_supplied', ciphertext: 'cipher' });
    const tgtConn = getConnectionByResourceId(tgt, 'local', conn.resourceId)!;
    updateConnection(tgt, tgtConn.id, { secretRef: 'secref_supplied' });

    const again = applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    expect(again.applied.filter((a) => a.kind === 'trigger').map((a) => a.action)).toEqual([
      'updated',
    ]);
    expect(getTriggerByResourceId(tgt, 'local', trig.resourceId)!.enabled).toBe(true);
  });

  it('does NOT over-disable: an imported enabled trigger whose connection needs no secret stays enabled', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'Local LLM',
      kind: 'ollama', // in llm_call connectionKinds, credential-less → not_required → ready
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(src, triggerOn(v.id));

    const tgt = freshDb().db;
    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(getTriggerByResourceId(tgt, 'local', trig.resourceId)!.enabled).toBe(true);
  });

  it('REVERSE: an import that makes an existing connection unready disables a pre-existing DB-only dependent trigger', () => {
    // tgt: a READY (ollama) connection + a version referencing it + a DB-only
    // enabled trigger bound to that version — NONE of the trigger is on the branch.
    const tgt = freshDb().db;
    const conn = createConnection(tgt, {
      ownerId: 'local',
      name: 'C',
      kind: 'ollama',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(tgt, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(tgt, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(tgt, triggerOn(v.id)); // enabled, bound, DB-only

    // Branch = the same connection/pipeline/version by resourceId, but the
    // connection is now a needs-secret kind (unready on import) and NO trigger.
    const src = freshDb().db;
    const srcConn = createConnection(
      src,
      { ownerId: 'local', name: 'C', kind: 'anthropic_api', config: {}, secretRef: null },
      { resourceId: conn.resourceId },
    );
    const srcPipe = createPipeline(
      src,
      { ownerId: 'local', name: 'P' },
      { resourceId: pipe.resourceId },
    );
    createPipelineVersion(
      src,
      { ...baseVersion(srcPipe.id), nodes: [llmNode('n1', srcConn.id)] },
      { resourceId: v.resourceId },
    );

    applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');

    // The connection is now unready and its DB-only dependent trigger was disabled.
    expect(getConnectionByResourceId(tgt, 'local', conn.resourceId)!.secretStatus).toBe(
      'needs_secret',
    );
    const after = getTrigger(tgt, trig.id)!;
    expect(after.enabled).toBe(false);

    // Reverse-gate idempotent: re-importing the (now-unchanged) branch touches
    // nothing — the connection is already unready + the trigger already disabled.
    const again = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(again.applied.find((a) => a.kind === 'connection')!.action).toBe('unchanged');
    expect(getTrigger(tgt, trig.id)!.updatedAt).toBe(after.updatedAt);
  });

  it('REVERSE no over-disable: a touched connection that STAYS ready leaves its dependent trigger enabled', () => {
    const tgt = freshDb().db;
    const conn = createConnection(tgt, {
      ownerId: 'local',
      name: 'C',
      kind: 'ollama',
      config: {},
      secretRef: null,
    });
    const pipe = createPipeline(tgt, { ownerId: 'local', name: 'P' });
    const v = createPipelineVersion(tgt, {
      ...baseVersion(pipe.id),
      nodes: [llmNode('n1', conn.id)],
    });
    const trig = createTrigger(tgt, triggerOn(v.id));

    // Branch updates the connection (kind ollama → http, both credential-less →
    // still READY) so it is TOUCHED (updated) but not unready.
    const src = freshDb().db;
    const srcConn = createConnection(
      src,
      {
        ownerId: 'local',
        name: 'C',
        kind: 'http',
        config: { baseUrl: 'https://x' },
        secretRef: null,
      },
      { resourceId: conn.resourceId },
    );
    const srcPipe = createPipeline(
      src,
      { ownerId: 'local', name: 'P' },
      { resourceId: pipe.resourceId },
    );
    createPipelineVersion(
      src,
      { ...baseVersion(srcPipe.id), nodes: [llmNode('n1', srcConn.id)] },
      { resourceId: v.resourceId },
    );

    const result = applyWorkspace(tgt, 'local', snapshot(src), 'sha1', 'main');
    expect(result.applied.find((a) => a.kind === 'connection')!.action).toBe('updated');
    expect(getTrigger(tgt, trig.id)!.enabled).toBe(true);
  });
});

// #1114 (M2 slice 2) — the `dataset` resource across the portability seam. The
// property under test throughout is the one that would break git most QUIETLY:
// a dataset's `connectionId` is a LOCAL db id, and committing it verbatim would
// put one workspace's private key into a shared repo, where it resolves to
// nothing — or to a DIFFERENT connection — on import, with nothing thrown.
describe('applyWorkspace — datasets (#1114)', () => {
  const columns = [{ name: 'id', type: 'integer' as const, nullable: false }];

  function sourceWorkspace() {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'Warehouse',
      kind: 'fs',
      config: { roots: ['/data'] },
      secretRef: null,
    });
    const dataset = createDataset(src, {
      ownerId: 'local',
      name: 'Customers CSV',
      connectionId: conn.id,
      kind: 'delimited',
      config: { path: 'customers.csv', header: true },
      columns,
      parameters: ['path'],
    });
    return { src, conn, dataset };
  }

  it('commits the store as a resourceId, never the local db id', () => {
    const { src, conn, dataset } = sourceWorkspace();
    const branch = snapshot(src);

    expect(branch.datasets).toHaveLength(1);
    const committed = branch.datasets[0]!;
    expect(committed.path).toBe('datasets/customers-csv.json');
    // THE assertion this whole slice turns on.
    expect(committed.data.connectionId).toBe(conn.resourceId);
    expect(committed.data.connectionId).not.toBe(conn.id);
    expect(dataset.connectionId).toBe(conn.id);
  });

  it('round-trips into a DIFFERENT workspace, re-resolving the store locally', () => {
    const { src, dataset } = sourceWorkspace();
    const branch = snapshot(src);

    // A genuinely separate workspace: its own db, so every local id differs.
    const dst = freshDb().db;
    const result = applyWorkspace(dst, 'local', branch, 'head1', 'main');
    expect(result.refused).toBe(false);

    const landed = getDatasetByResourceId(dst, 'local', dataset.resourceId)!;
    expect(landed).not.toBeNull();
    expect(landed.name).toBe('Customers CSV');
    expect(landed.columns).toEqual(columns);
    expect(landed.parameters).toEqual(['path']);
    // The ref was resolved back to a LOCAL id — this workspace's own connection,
    // created by the connection phase earlier in the same apply.
    const localConn = listConnections(dst, 'local')[0]!;
    expect(landed.connectionId).toBe(localConn.id);
    expect(landed.connectionId).not.toBe(dataset.connectionId);
  });

  it('re-applying an unchanged branch reports `unchanged`, not a rewrite', () => {
    const { src } = sourceWorkspace();
    const branch = snapshot(src);
    const dst = freshDb().db;

    applyWorkspace(dst, 'local', branch, 'head1', 'main');
    const second = applyWorkspace(dst, 'local', branch, 'head1', 'main');

    const datasetApplied = second.applied.filter((a) => a.kind === 'dataset');
    expect(datasetApplied).toHaveLength(1);
    expect(datasetApplied[0]!.action).toBe('unchanged');
    expect(listDatasets(dst, 'local')).toHaveLength(1);
  });

  it('an edited dataset re-applies as `updated`', () => {
    const { src, dataset } = sourceWorkspace();
    const dst = freshDb().db;
    applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    updateDataset(src, dataset.id, { config: { path: 'customers-v2.csv', header: true } });
    const second = applyWorkspace(dst, 'local', snapshot(src), 'head2', 'main');

    const datasetApplied = second.applied.filter((a) => a.kind === 'dataset');
    expect(datasetApplied[0]!.action).toBe('updated');
    expect(getDatasetByResourceId(dst, 'local', dataset.resourceId)!.config).toEqual({
      path: 'customers-v2.csv',
      header: true,
    });
  });

  // The apply is atomic and fail-closed: a branch naming a store that is neither
  // on the branch nor in the workspace is BROKEN, and writing a dataset that
  // points at nothing is worse than refusing.
  it('refuses a branch whose dataset names an unresolvable store, naming the dataset', () => {
    const { src } = sourceWorkspace();
    const branch = snapshot(src);
    // Drop the connection file, keeping the dataset that references it.
    const broken: ParsedWorkspace = { ...branch, connections: [] };
    const dst = freshDb().db;

    expect(() => applyWorkspace(dst, 'local', broken, 'head1', 'main')).toThrow(
      /dataset "Customers CSV" lives in connection/,
    );
    // Nothing was written — the whole apply rolled back.
    expect(listDatasets(dst, 'local')).toHaveLength(0);
  });

  // The consequence of `datasets.connection_id` carrying NO foreign key (0036).
  // The dataset survives its store's deletion, and the serializer then DISCLOSES
  // it rather than committing a dangling id or silently dropping it.
  it('discloses — never silently drops — a dataset whose store was hard-deleted', () => {
    const { src, conn, dataset } = sourceWorkspace();
    deleteConnection(src, conn.id);

    const { files, unserializable } = serializeWorkspaceTolerant(src, 'local');

    expect(files.some((f) => f.path.startsWith('datasets/'))).toBe(false);
    expect(unserializable).toHaveLength(1);
    expect(unserializable[0]).toMatchObject({
      kind: 'dataset',
      ref: 'store',
      nodeId: null,
      danglingId: conn.id,
      resourceId: dataset.resourceId,
      name: 'Customers CSV',
      path: 'datasets/customers-csv.json',
    });
    // ...and the sentence says CONNECTION, not "pipeline version" — the tail the
    // describe-chain would otherwise have fallen through to.
    expect(describeUnserializable(unserializable[0]!)).toBe(
      `binds connection "${conn.id}", which no longer exists`,
    );
  });
});

/**
 * #1110 — the apply's two refusal CHANNELS, and what each one tells the operator.
 *
 * Both halves of the ticket are one property seen twice: a refused git import
 * must name the branch file (or the resource) the operator has to go and edit.
 * Before this, an apply could refuse in two ways and say nothing useful either
 * time — a `WorkspaceApplyError` fell through to a message-less `500`, and a
 * repo-layer `ZodError` named a schema field with no clue WHICH of N branch files
 * carried it.
 */
describe('#1110 — a refused apply says what to fix', () => {
  /**
   * The fault is what selects the handler branch (`errors.ts`), so it is asserted
   * on a REAL throw from a real fixture rather than on a hand-built error — a test
   * that constructs the error it then inspects would pass with every throw site
   * misclassified.
   */
  it('classifies a branch-content refusal as `conflict`, not an internal fault', () => {
    const db = freshDb().db;
    const pipe = createPipeline(db, { ownerId: 'local', name: 'P' });
    createPipelineVersion(db, {
      ...baseVersion(pipe.id),
      outputs: [{ name: 'orig', type: 'string' }],
    });
    const incoming = snapshot(db);
    // Same immutable version id, different content — an operator-fixable
    // disagreement between the branch and the workspace.
    incoming.pipelines[0]!.data.versions[0]!.outputs = [{ name: 'tampered', type: 'string' }];

    let thrown: unknown;
    try {
      applyWorkspace(db, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(WorkspaceApplyError);
    expect((thrown as WorkspaceApplyError).fault).toBe('conflict');
    // And the message is the part the 409 now carries — it must name the version.
    expect((thrown as WorkspaceApplyError).message).toContain('reuses an existing immutable');
  });

  /**
   * A REFERENCE refusal, the other shape of `conflict`: the branch names a
   * connection that is on neither side. Distinct fixture from the one above
   * because it comes from a different throw site (`remapNodeToDb`), and the
   * classification is per-site.
   */
  it('classifies an unresolvable branch ref as `conflict` and names the node', () => {
    const src = freshDb().db;
    const conn = createConnection(src, {
      ownerId: 'local',
      name: 'My Conn',
      kind: 'http',
      config: { baseUrl: 'https://x' },
      secretRef: null,
    });
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'send',
          type: 'llm_call',
          config: { prompt: 'p' },
          connectionId: conn.id,
          position: { x: 0, y: 0 },
        },
      ],
    });
    const incoming = snapshot(src);
    // The branch is INCOMPLETE: the connection file never made it into the commit.
    incoming.connections = [];

    let thrown: unknown;
    try {
      applyWorkspace(freshDb().db, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(WorkspaceApplyError);
    expect((thrown as WorkspaceApplyError).fault).toBe('conflict');
    expect((thrown as WorkspaceApplyError).message).toContain('node "send"');
  });

  /**
   * The second half of #1110: `createPipeline` parses `NewPipelineSchema`
   * internally and throws a bare `ZodError` naming `concurrency` and nothing else.
   * `attributedTo` puts the branch FILE in front of it.
   *
   * `concurrency: 0` specifically, because it is the pipeline twin of #1091's
   * trigger case: the STORED `PipelineSchema` accepts any number, and only the
   * strict `NewPipelineSchema` (`.int().positive()`) refuses it — so a hand-edited
   * branch is exactly how one arrives, and only the CREATE path catches it.
   */
  it('attributes a corrupt branch PIPELINE file to its path on the create path', () => {
    const src = freshDb().db;
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, baseVersion(pipe.id));
    const incoming = snapshot(src);
    incoming.pipelines[0]!.data.pipeline.concurrency = 0;

    const tgt = freshDb().db;
    let thrown: unknown;
    try {
      applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    expect(paths).toContain(`pipeline ${incoming.pipelines[0]!.path}.concurrency`);
    // Atomic: nothing from this branch was written.
    expect(listPipelines(tgt, 'local')).toHaveLength(0);
  });

  /**
   * The UPDATE path, which is why this is a wrapper around the CALL and not a
   * pre-gate: `updateConnection` validates a MERGED row through the full stored
   * `ConnectionSchema`, so a pre-gate on `NewConnectionSchema.partial()` would be
   * a different predicate and could pass while the repo still threw unattributed.
   */
  it('attributes a corrupt branch CONNECTION file to its path on the update path', () => {
    const db = freshDb().db;
    createConnection(db, {
      ownerId: 'local',
      name: 'My Conn',
      kind: 'http',
      config: { baseUrl: 'https://x' },
      secretRef: null,
    });
    const incoming = snapshot(db);
    // An empty name is refused by BOTH schemas; the row already exists, so this
    // takes the `updated` arm.
    incoming.connections[0]!.data.name = '';
    incoming.connections[0]!.data.config = { baseUrl: 'https://changed' };

    let thrown: unknown;
    try {
      applyWorkspace(db, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    expect(paths).toContain(`connection ${incoming.connections[0]!.path}.name`);
    // Atomic: the original row is untouched.
    expect(listConnections(db, 'local')[0]!.name).toBe('My Conn');
  });

  /**
   * The third resource, so the wrapper is proven per-KIND and not only per-path:
   * the label is built from `inc.path` inside each applier's own loop, so a kind
   * whose loop forgot to pass it would attribute to the wrong file — or to
   * `undefined` — with nothing else failing.
   */
  it('attributes a corrupt branch DATASET file to its path', () => {
    const src = freshDb().db;
    const store = createConnection(src, {
      ownerId: 'local',
      name: 'Store',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    createDataset(src, {
      ownerId: 'local',
      name: 'Src',
      connectionId: store.id,
      kind: 'table',
      config: {},
      columns: [],
    });
    const incoming = snapshot(src);
    incoming.datasets[0]!.data.name = '';

    const tgt = freshDb().db;
    let thrown: unknown;
    try {
      applyWorkspace(tgt, 'local', incoming, 'sha1', 'main');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const paths = (thrown as ZodError).issues.map((i) => i.path.join('.'));
    expect(paths).toContain(`dataset ${incoming.datasets[0]!.path}.name`);
    // Atomic: the connection that applies BEFORE datasets is rolled back too.
    expect(listDatasets(tgt, 'local')).toHaveLength(0);
    expect(listConnections(tgt, 'local')).toHaveLength(0);
  });
});

/**
 * #1137 — the refusal channel gets a FAULT, like the other one.
 *
 * `attributedRefusal` re-paths a repo `ZodError` to name the branch file, which
 * is right for a field the operator committed and wrong for one they never
 * wrote. The write objects carry server-supplied fields (`ownerId`, `pipelineId`,
 * the read-back row's `id`/`createdAt`/provenance…), so an internal bug that
 * produced a malformed one of those was answered `400 validation_error` pointing
 * at a file that is fine — the exact confusion `WorkspaceApplyFault` was added to
 * prevent on the `WorkspaceApplyError` channel.
 *
 * These drive the predicate directly rather than through `applyWorkspace`,
 * because the case is unreachable from branch content BY CONSTRUCTION: every
 * key in the set is one the branch cannot name (that is what puts it in the
 * set). A test that fed corrupt files through the real apply would be testing
 * the 400 path and calling it the 500 path.
 */
describe("#1137 — a server-supplied field is OUR fault, not the branch file's", () => {
  /** The shape a repo layer throws: a bare `ZodError` naming schema fields. */
  function repoError(...paths: Array<Array<string | number>>): ZodError {
    return new ZodError(
      paths.map((path) => ({
        code: 'invalid_type' as const,
        expected: 'string' as const,
        path,
        message: 'Invalid input: expected string, received undefined',
        input: undefined,
      })),
    );
  }

  function refusalFor(error: ZodError): unknown {
    let thrown: unknown;
    try {
      attributedTo('connection connections/c.json', () => {
        throw error;
      });
    } catch (err) {
      thrown = err;
    }
    return thrown;
  }

  it('routes a ZodError rooted at a server-supplied field to an INTERNAL fault', () => {
    const thrown = refusalFor(repoError(['ownerId']));
    expect(thrown).toBeInstanceOf(WorkspaceApplyError);
    expect((thrown as WorkspaceApplyError).fault).toBe('internal');
    // ...and NOT the 400 channel, which is the whole point.
    expect(thrown).not.toBeInstanceOf(ZodError);
    // The diagnosis is in the message, which reaches `request.log.error` only —
    // `registerErrorHandler` answers an `internal` fault with a fixed string.
    expect((thrown as Error).message).toContain('ownerId');
    expect((thrown as Error).message).toContain('server defect');
  });

  it('still re-paths a BRANCH-derived field to the file, unchanged (#1110 survives)', () => {
    const thrown = refusalFor(repoError(['config', 'baseUrl']));
    expect(thrown).toBeInstanceOf(ZodError);
    expect((thrown as ZodError).issues.map((i) => i.path.join('.'))).toEqual([
      'connection connections/c.json.config.baseUrl',
    ]);
  });

  it('makes the WHOLE error internal when ANY issue is server-rooted', () => {
    const thrown = refusalFor(repoError(['config', 'baseUrl'], ['createdAt']));
    expect(thrown).toBeInstanceOf(WorkspaceApplyError);
    expect((thrown as WorkspaceApplyError).fault).toBe('internal');
    // The actionable issue is not LOST — it is in the logged message, so the
    // server-side diagnosis still names both.
    expect((thrown as Error).message).toContain('config.baseUrl');
  });

  it('is blind to a server-supplied NAME appearing deeper than the root', () => {
    // `config.ownerId` is authoring content that happens to share a name. Only
    // the ROOT segment decides, or an activity config field could silently
    // suppress a real 400.
    const thrown = refusalFor(repoError(['config', 'ownerId']));
    expect(thrown).toBeInstanceOf(ZodError);
  });

  it('EXCLUDES resourceId from being treated as branch-derived', () => {
    // G5c lets the file carry a resourceId, but a malformed one is refused as an
    // `unparseable` diagnostic before any write — so reaching the repo layer with
    // a bad one means WE minted it. See `SERVER_SUPPLIED_WRITE_KEYS`.
    const thrown = refusalFor(repoError(['resourceId']));
    expect(thrown).toBeInstanceOf(WorkspaceApplyError);
    expect((thrown as WorkspaceApplyError).fault).toBe('internal');
  });

  it('keeps a ROOT-LEVEL issue (empty path) in the 400 channel', () => {
    // Zod reports `path: []` for a whole-object failure. The discriminator does
    // not match, so it re-paths as branch-derived — deliberately. A root-level
    // rule on a write schema is a CROSS-FIELD rule over authoring content, so
    // the operator is who can fix it; failing closed would convert the most
    // actionable class of error into an opaque 500. Unreachable today (no write
    // schema here is root-`.strict()` or root-refined), pinned so that if one
    // ever is, the polarity is a decision rather than a discovery.
    const thrown = refusalFor(repoError([]));
    expect(thrown).toBeInstanceOf(ZodError);
    expect((thrown as ZodError).issues.map((i) => i.path.join('.'))).toEqual([
      'connection connections/c.json',
    ]);
  });

  it('leaves a non-ZodError untouched', () => {
    const boom = new Error('not a zod error');
    let thrown: unknown;
    try {
      attributedTo('connection connections/c.json', () => {
        throw boom;
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBe(boom);
  });

  /**
   * The TOTALITY pin, and the reason the hand-written set is allowed to be
   * hand-written at all — the `APPLY_RANK` precedent in this same module.
   *
   * A field the STORED schema declares and the `New*Schema` omits can only be
   * produced by the repo layer, and every repo create ends with a read-back
   * `parse` of the assembled row INSIDE an `attributedTo` closure. So the
   * difference between each pair is exactly the set of keys that must not be
   * attributed to a branch file. Adding a server-minted column to any of these
   * five resources fails HERE, on the day it is added, rather than shipping a
   * misattributed 400 nobody notices.
   *
   * The input-side keys (`ownerId`, `secretRef`, `pipelineId`,
   * `pipelineVersionId`, `webhook`) are invisible to this — they are IN the
   * `New*Schema` and are supplied by this module's own call sites, which is a
   * fact about `workspace-apply.ts`, not about the schemas.
   */
  it('SERVER_SUPPLIED_WRITE_KEYS covers every New*Schema omission', () => {
    const pairs: Array<[string, z.ZodObject, z.ZodObject]> = [
      ['connection', ConnectionSchema, NewConnectionSchema],
      ['dataset', DatasetSchema, NewDatasetSchema],
      ['pipeline', PipelineSchema, NewPipelineSchema],
      ['pipelineVersion', PipelineVersionSchema, NewPipelineVersionSchema],
      ['trigger', TriggerSchema, NewTriggerSchema],
    ];
    const uncovered: string[] = [];
    for (const [name, stored, write] of pairs) {
      const writeKeys = new Set(Object.keys(write.shape));
      for (const key of Object.keys(stored.shape)) {
        if (writeKeys.has(key)) continue;
        if (!SERVER_SUPPLIED_WRITE_KEYS.has(key)) uncovered.push(`${name}.${key}`);
      }
    }
    expect(uncovered).toEqual([]);
  });
});

describe('applyWorkspace — global parameters (#844 GL6)', () => {
  type TestDb = ReturnType<typeof freshDb>['db'];

  function global(db: TestDb, name: string, type: 'string' | 'number' | 'json', value: unknown) {
    return createGlobalParam(db, { ownerId: 'local', name, type, value, description: 'd' });
  }

  function globalsOf(db: TestDb) {
    return listOwnerGlobalParams(db, 'local').map(({ name, type, value, description }) => ({
      name,
      type,
      value,
      description,
    }));
  }

  it('commits name, type, value and description only, one file per global', () => {
    const src = freshDb().db;
    global(src, 'apiUrl', 'string', 'https://prod');
    const branch = snapshot(src);

    expect(branch.globalParams).toHaveLength(1);
    const committed = branch.globalParams[0]!;
    expect(committed.path).toBe('global-params/apiurl.json');
    expect(committed.resourceId).toBe('apiurl');
    expect(committed.data).toEqual({
      name: 'apiUrl',
      type: 'string',
      value: 'https://prod',
      description: 'd',
    });
    const file = serializeWorkspace(src, 'local').find((f) => f.path === committed.path)!;
    expect(file.contents).not.toMatch(/"(id|ownerId|createdAt|updatedAt|resourceId)"/);
  });

  // A row stored before GL3 reserved `__proto__`: no version can read it, and a
  // committed file holding it would be refused by every collaborator's apply.
  it('does not commit a global whose name breaks the rule', () => {
    const src = freshDb().db;
    global(src, '__proto__', 'string', 'x');
    global(src, 'ok', 'string', 'y');
    expect(snapshot(src).globalParams.map((g) => g.data.name)).toEqual(['ok']);
  });

  // The preview reads a snapshot that leaves such a row out, so the apply must
  // too, or the two disagree: the preview says `create`, the apply updates.
  it('treats a stored rule-breaking name as absent, as the preview does', () => {
    const dst = freshDb().db;
    global(dst, '__proto__', 'string', 'stored');
    const branch = snapshot(freshDb().db);
    branch.globalParams.push({
      path: 'global-params/proto.json',
      resourceId: '__proto__',
      data: { name: '__proto__', type: 'string', value: 'branch', description: '' },
    });

    expect(() => applyWorkspace(dst, 'local', branch, 'head1', 'main')).toThrow(/reserved/);
    expect(globalsOf(dst).map((g) => g.value)).toEqual(['stored']);
  });

  it('round-trips into a DIFFERENT workspace', () => {
    const src = freshDb().db;
    global(src, 'apiUrl', 'string', 'https://prod');
    global(src, 'cfg', 'json', { a: [1, null] });
    const dst = freshDb().db;

    const result = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(result.refused).toBe(false);
    expect(result.diagnostics).toEqual([]);
    expect(result.applied.filter((a) => a.kind === 'global-param').map((a) => a.action)).toEqual([
      'created',
      'created',
    ]);
    expect(globalsOf(dst)).toEqual(globalsOf(src));
  });

  it('re-applying an unchanged branch reports `unchanged`', () => {
    const src = freshDb().db;
    global(src, 'apiUrl', 'string', 'https://prod');
    const dst = freshDb().db;
    applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');
    const before = listOwnerGlobalParams(dst, 'local')[0]!;

    const second = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(second.applied.map((a) => [a.kind, a.action])).toEqual([['global-param', 'unchanged']]);
    expect(listOwnerGlobalParams(dst, 'local')[0]!.updatedAt).toBe(before.updatedAt);
  });

  it('an edited value or description re-applies as `updated`', () => {
    const src = freshDb().db;
    const g = global(src, 'apiUrl', 'string', 'https://prod');
    const dst = freshDb().db;
    applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    updateGlobalParam(src, g.id, { value: 'https://staging', description: 'moved' });
    const result = applyWorkspace(dst, 'local', snapshot(src), 'head2', 'main');

    expect(result.applied.map((a) => a.action)).toEqual(['updated']);
    expect(globalsOf(dst)).toEqual([
      { name: 'apiUrl', type: 'string', value: 'https://staging', description: 'moved' },
    ]);
  });

  // Spec GL-D6 drift rule 1: the DB is the runtime source of truth.
  it('never deletes a stored global the branch lacks', () => {
    const src = freshDb().db;
    const dst = freshDb().db;
    global(dst, 'localOnly', 'string', 'kept');

    const result = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(result.refused).toBe(false);
    expect(globalsOf(dst).map((g) => g.name)).toEqual(['localOnly']);
  });

  // Spec GL-D6 drift rule 2: a retype would break every version typed against
  // the stored type, so the file is reported and not written — and the rest of
  // the branch still applies.
  it('skips a branch global whose type differs, reports it, and applies the rest', () => {
    const src = freshDb().db;
    global(src, 'limit', 'string', '10');
    global(src, 'apiUrl', 'string', 'https://prod');
    const dst = freshDb().db;
    global(dst, 'limit', 'number', 5);

    const result = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(result.refused).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: 'global-params/limit.json',
        code: 'global_param_conflict',
        message: expect.stringContaining('"limit" is a number here but a string on the branch'),
      },
    ]);
    expect(result.applied.map((a) => [a.path, a.action])).toEqual([
      ['global-params/apiurl.json', 'created'],
    ]);
    expect(globalsOf(dst).find((g) => g.name === 'limit')).toMatchObject({
      type: 'number',
      value: 5,
    });
  });

  // GL-D6: names match case-insensitively, and a name is immutable, so the
  // stored spelling stays while the value is written.
  it('matches a name case-insensitively and keeps the stored spelling', () => {
    const src = freshDb().db;
    global(src, 'APIURL', 'string', 'https://staging');
    const dst = freshDb().db;
    global(dst, 'apiUrl', 'string', 'https://prod');

    const result = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(result.applied.map((a) => [a.resourceId, a.action])).toEqual([['apiurl', 'updated']]);
    expect(globalsOf(dst)).toEqual([
      { name: 'apiUrl', type: 'string', value: 'https://staging', description: 'd' },
    ]);
  });

  // A hand-edited file meets the rules `POST /api/global-params` applies, and a
  // refusal refuses the whole atomic apply.
  it('refuses the whole apply when a branch value does not match its type', () => {
    const src = freshDb().db;
    global(src, 'apiUrl', 'string', 'https://prod');
    global(src, 'limit', 'number', 5);
    const branch = snapshot(src);
    const bad = branch.globalParams.find((g) => g.data.name === 'limit')!;
    bad.data = { ...bad.data, value: 'five' };
    const dst = freshDb().db;

    expect(() => applyWorkspace(dst, 'local', branch, 'head1', 'main')).toThrow(
      /global-params\/limit\.json/,
    );
    expect(globalsOf(dst)).toEqual([]);

    // The same rule on an UPDATE of a matched global.
    global(dst, 'limit', 'number', 1);
    expect(() => applyWorkspace(dst, 'local', branch, 'head1', 'main')).toThrow(
      /global-params\/limit\.json/,
    );
    expect(globalsOf(dst).find((g) => g.name === 'limit')!.value).toBe(1);
  });

  it('a pulled pipeline that reads a pulled global passes the save gate', () => {
    const src = freshDb().db;
    global(src, 'apiUrl', 'string', 'https://prod');
    const pipe = createPipeline(src, { ownerId: 'local', name: 'P' });
    createPipelineVersion(src, {
      ...baseVersion(pipe.id),
      nodes: [
        {
          id: 'n1',
          type: 'llm_call',
          config: { prompt: 'call ${global.apiUrl}' },
          position: { x: 0, y: 0 },
        },
      ],
    });
    const dst = freshDb().db;

    const result = applyWorkspace(dst, 'local', snapshot(src), 'head1', 'main');

    expect(result.refused).toBe(false);
    expect(result.applied.map((a) => [a.kind, a.action])).toEqual([
      ['global-param', 'created'],
      ['pipeline', 'created'],
    ]);
  });
});
