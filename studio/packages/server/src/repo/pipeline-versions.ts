import { and, asc, desc, eq, gt, inArray, max } from 'drizzle-orm';
import { z } from 'zod';
import {
  GlobalReadSchema,
  lowerPipelineNodes,
  NewPipelineVersionSchema,
  PipelineVersionSchema,
  StrictNodeSchema,
  validatePipelineDoc,
  type ActivityCatalog,
  type NewPipelineVersion,
  type PipelineResolver,
  type GlobalRead,
  type PipelineVersion,
  summarizeIssueList,
  switchedOffNodeIds,
} from '@autonomy-studio/shared';
import { pipelines, pipelineVersions } from '../db/schema.js';
import { listOwnerGlobalTypes } from './global-params.js';
import { newId } from './ids.js';
import { getPipeline, type CreateResourceOptions } from './pipelines.js';
import type { Db } from './types.js';

/**
 * Thrown by `createPipelineVersion` for a doc that is schema-valid but fails
 * the engine's STRUCTURAL/`${}` rules (#444). `issues` is the complete list
 * (never just the first) so an author fixes the whole doc in one round-trip.
 *
 * Mapped to `400 invalid_pipeline_doc` by `errors.ts`. Defined here, in the
 * repo layer, mirroring `PipelineHasRunsError`: the repo owns the rule, and
 * `errors.ts` (which imports FROM repo) owns the HTTP mapping — importing the
 * server-layer `BadRequestError` here would invert that dependency.
 *
 * ## Why the `message` is bounded but `issues` is not
 *
 * The client renders the MESSAGE for this error, not `issues[]` (`errors.ts`,
 * `web/src/api/client.ts`), so the message is the representation that must not
 * be O(doc): `summarizeIssueList` names the first `ISSUE_LIST_CAP` and STATES
 * the remainder ("…and N more") instead of joining the tail. `this.issues`
 * deliberately keeps the COMPLETE list — only the rendered summary is capped,
 * and the count in the prefix above is always the true total. Same cap the
 * response `issues[]` array uses via `capIssues`: both are representations of
 * the SAME list and neither may re-emit it whole. Truncation is STATED, never a
 * silent tail drop (the F13a/#473 rule; #496).
 *
 * #1183 moved the slice/join/tail itself to `shared`'s `summarizeIssueList`,
 * where `formatZodIssues` needed the identical bound, so the "…and N more" tail
 * has ONE spelling. (`workspace-serialize.ts`'s `MAX_NAMED_OFFENDERS` tail is a
 * separate, drifted spelling — "; and N more", no ellipsis — deliberately NOT
 * folded in: it caps offender NAMES, not validation issues.)
 */
export class InvalidPipelineDocError extends Error {
  constructor(public readonly issues: string[]) {
    super(
      `Pipeline doc is invalid (${issues.length} issue${issues.length === 1 ? '' : 's'}): ` +
        summarizeIssueList(issues),
    );
    this.name = 'InvalidPipelineDocError';
  }
}

/**
 * PipelineVersion is IMMUTABLE once written (the ticket's headline
 * invariant): there is deliberately no `updatePipelineVersion` export in
 * this module. `version` auto-increments per `pipelineId` — computed inside
 * a transaction so the read-max-then-insert isn't racy against a concurrent
 * writer on the same `pipelineId` (better-sqlite3 is a single connection,
 * but `db.transaction` still gives us the atomic read+insert for free and
 * documents the intent).
 *
 * NOTE: this `max()+1` numbering relies on better-sqlite3's synchronous,
 * single-writer connection model (no other connection can interleave a write
 * between the read and the insert). The `pipeline_versions_pipeline_id_version_idx`
 * UNIQUE index is the real backstop against any cross-connection race, not
 * this transaction.
 */
export interface CreatePipelineVersionOptions extends CreateResourceOptions {
  /** F10: audit facts supplied only by the authenticated interactive-save route. */
  authorId?: string | null;
  changeNote?: string | null;
  /**
   * #1395 OR4 — mint a DEBUG version (the editor's unsaved draft). It numbers in
   * its own sequence, never appears in a listing or as the head, and is deletable
   * by the retention sweep. Only `POST /api/pipelines/:id/debug-runs` sets it.
   */
  debug?: boolean;
  /**
   * #1480 — the activity catalog the save gate checks `type` and literal
   * `config` against. Defaults to the shared catalog, which is the executor's;
   * a test that runs an injected executor catalog passes the same one here.
   */
  catalog?: ActivityCatalog;
  /**
   * #1492 — skip #1480's activity type/config check, and ONLY that check. Set by
   * portable import alone, and only for a HISTORICAL version (never the one that
   * becomes the head): an exported history can hold a version saved before #1480
   * that the check now refuses, and refusing it would refuse the whole pipeline
   * though nothing about it can be repaired. The import reports what it admitted.
   */
  skipActivityChecks?: boolean;
}

/**
 * The outcome of THE write gate, without the write. `ok: false` carries exactly
 * the issues `createPipelineVersion` would throw as `InvalidPipelineDocError`;
 * `ok: true` carries what the insert needs, so the gate runs once per save.
 */
type VersionGate =
  | { ok: false; issues: string[] }
  | {
      ok: true;
      lowered: z.output<typeof NewPipelineVersionSchema>;
      id: string;
      globals: ReturnType<typeof listOwnerGlobalTypes>;
      globalReadNames: Set<string>;
    };

/**
 * #1476 OR28 — the editor's Validate: THE save gate run as a dry run. Returns
 * the issues a save of `input` would be refused with — the same list, in the
 * same order — and writes nothing. A doc the strict parse refuses still throws
 * its `ZodError`, as a save does.
 *
 * It exists because the web client's own badges are `validatePipelineDoc`
 * WITHOUT the server's reads: the owner-scoped call-graph walk and the
 * debug-callee refusal both need the database, so a draft can look clean in
 * the editor and still be refused on save.
 */
export function checkPipelineVersion(
  db: Db,
  input: NewPipelineVersion,
  opts?: CreatePipelineVersionOptions,
): string[] {
  const gate = gatePipelineVersion(db, input, opts);
  return gate.ok ? [] : gate.issues;
}

export function createPipelineVersion(
  db: Db,
  input: NewPipelineVersion,
  opts?: CreatePipelineVersionOptions,
): PipelineVersion {
  const gate = gatePipelineVersion(db, input, opts);
  if (!gate.ok) throw new InvalidPipelineDocError(gate.issues);
  const { lowered, id, globals, globalReadNames } = gate;
  const globalReads: GlobalRead[] = [...globalReadNames].sort().map((name) => {
    const type = globals.get(name);
    // The validator adds a name only after finding it in `globals`.
    if (type === undefined) throw new Error(`global read '${name}' has no type`);
    return { name, type };
  });

  const debug = opts?.debug ?? false;
  return db.transaction((tx) => {
    // Numbered within its own kind (#1395): a Debug never takes, or leaves a gap
    // in, the saved sequence.
    const maxRow = tx
      .select({ maxVersion: max(pipelineVersions.version) })
      .from(pipelineVersions)
      .where(
        and(eq(pipelineVersions.pipelineId, lowered.pipelineId), eq(pipelineVersions.debug, debug)),
      )
      .get();
    const nextVersion = (maxRow?.maxVersion ?? 0) + 1;

    // Persist the LOWERED doc (#456 G1): validating `lowered` but storing
    // `parsed` would certify a seeded contract that is never written — the
    // worst outcome (validation passes against a contract the runtime lacks).
    const row: PipelineVersion = {
      id, // minted above (before validation) so the call graph had a `selfId`
      // #3 G1 — every immutable version gets its OWN stable identity
      // ((pipelineId, version#) is not stable across machines).
      // #3 G5c — the workspace-git reconcile apply PRESERVES the file's version
      // resourceId so a re-pull recognises the same immutable version instead of
      // re-minting it (and any binding to it keeps resolving); else mint fresh.
      resourceId: opts?.resourceId ?? newId('res'),
      ...lowered,
      version: nextVersion,
      createdAt: Date.now(),
      // #3 G6b — git provenance, stamped ONCE at mint from the workspace-git
      // import context (`CreateResourceOptions`). `null` on every non-git create
      // path (this route, portable import, tests) — the honest "no source commit"
      // value, never a manufactured default (#473). Immutable hereafter (the
      // `no_update` trigger covers these columns like every other version field).
      sourceCommit: opts?.sourceCommit ?? null,
      sourceBranch: opts?.sourceBranch ?? null,
      sourceFilePath: opts?.sourceFilePath ?? null,
      sourceBlobSha: opts?.sourceBlobSha ?? null,
      authorId: opts?.authorId ?? null,
      changeNote: opts?.changeNote ?? null,
    };
    tx.insert(pipelineVersions)
      .values({ ...row, globalReads: JSON.stringify(globalReads), debug })
      .run();
    return PipelineVersionSchema.parse(row);
  });
}

/**
 * THE write gate (#444), up to but not including the insert — see the comments
 * inside for each stage. Shared by `createPipelineVersion` and
 * `checkPipelineVersion`, so a dry run can never drift from a save.
 */
function gatePipelineVersion(
  db: Db,
  input: NewPipelineVersion,
  opts?: CreatePipelineVersionOptions,
): VersionGate {
  const parsed = NewPipelineVersionSchema.parse(input);

  // #456 (F13b) — LOWER the catalog's canonical `outputs` into each known-type
  // node whose `config.outputs` is absent, so a version stored via ANY client
  // (API/import/CLI/test) carries the same contract the web palette seeds
  // client-side (`lowerNodeOutputs`). Without this a non-web-created node
  // persisted `absent`: the reducer stored the whole payload unchecked and
  // `validateRefs` name-checked nothing — one activity type, two runtime
  // contracts, decided by which client made the node.
  //
  // Runs AFTER the strict parse (before it, `input` is an unvalidated `z.input`)
  // and BEFORE `validatePipelineDoc` below, so `validateRefs` name-checks every
  // `${nodes.X.output.NAME}` ref against the SEEDED contract — that binding is
  // the whole point. The lowered nodes are RE-PARSED through `StrictNodeSchema`
  // to keep F13a's "strict on WRITE" invariant: this writes node configs the
  // strict path never saw, and the closing `PipelineVersionSchema.parse` is
  // read-tolerant, so without the re-parse a seeded contract would bypass the
  // write-path validation the field is supposed to have.
  //
  // #526 — the four passes and their ORDER (L4a derive → L11b derive → F13b seed
  // → L12 append) live in `lowerPipelineNodes`, not inline here, because the web
  // canvas's LOAD path must apply the IDENTICAL composition: it lowers a legacy
  // pre-F13b version for display so the author sees the contract this write path
  // will store on their next save. Two hand-written chains would be free to
  // drift, and that drift is invisible — the author authors `${}` refs against
  // one contract while the server stores another. See that function's doc for
  // why each pass sits where it does. The composition runs INSIDE the strict
  // re-parse below, so every lowered contract goes through F13a's
  // strict-on-write validation.
  const lowered = {
    ...parsed,
    nodes: z.array(StrictNodeSchema).parse(lowerPipelineNodes(parsed.nodes)),
  };

  // Mint the id BEFORE validation so the call-graph analysis (#495) has a
  // `selfId` — `validateCallGraph` short-circuits without one. The same id is
  // reused for the insert below (id generation is a pure, order-free `nanoid`;
  // minting it here instead of inside the txn changes nothing on the write).
  // A brand-new version's id is unknowable to the author, so a literal self-call
  // by id can never be authored; `selfId` here serves only to SEED the DFS root.
  const id = newId('pv');

  // OWNER-SCOPED `call_pipeline` resolver (#495). This closes the fail-open seam
  // #444's write gate left: without a resolver, `validateCallGraph` cannot see
  // past the caller's own doc, so a call chain that CYCLES or exceeds
  // `maxCallDepth` reached the reducer unrefused. The resolver is SYNCHRONOUS
  // (better-sqlite3 is synchronous), so `validatePipelineDoc` stays a pure core
  // with the DB read injected here, in the impure server layer.
  //
  // SECURITY — the resolver is the boundary that keeps #444's echo-safety intact
  // across the transitive call graph. `validateCallGraph` interpolates callee
  // version ids into its error strings; #444's argument that an error only ever
  // names the caller's OWN doc holds only if the walk never enters a version the
  // caller does not own. So the resolver returns a callee's `nodes` ONLY when the
  // callee's pipeline shares this caller's `ownerId`, and `undefined` otherwise —
  // a cross-owner (or missing, or dynamic `${}`) callee is SKIPPED before its id
  // can be echoed. Every id a 400 can carry is therefore either `selfId` or a
  // successfully-resolved OWNED version.
  //
  // `null` owner (a legacy/unowned pipeline) is treated as one shared bucket:
  // a null-owner caller resolves other null-owner versions. MVP uses a single
  // fixed `'local'` principal, so this never triggers today; it is the honest
  // reading of "owner = the `ownerId` value" for a future multi-tenant swap.
  // Memoize `pipelineId -> ownerId` so a DFS that reaches the same pipeline by
  // several call paths pays for the owner lookup once. The DFS is bounded by
  // `maxCallDepth`, so this is a small redundancy — but the cache is one Map and
  // costs nothing, and reads are safe to memoize: a pipeline's `ownerId` cannot
  // change under a single synchronous validation pass.
  const ownerIdByPipeline = new Map<string, string | null>();
  // `?? null` maps BOTH "pipeline record missing" and "exists but legitimately
  // unowned" to `null`, so both land in the shared null-owner bucket described
  // below. That conflation is safe today only because the MVP's fixed `'local'`
  // principal never leaves `callerOwnerId` null, so the null bucket is never
  // actually entered. A multi-tenant swap that introduces real null-owner callers
  // MUST split these (a missing pipeline is a broken FK, not an unowned peer, and
  // should resolve to `undefined`/skip, not join the caller's bucket).
  const ownerIdOf = (pipelineId: string): string | null => {
    const cached = ownerIdByPipeline.get(pipelineId);
    if (cached !== undefined) return cached;
    const ownerId = getPipeline(db, pipelineId)?.ownerId ?? null;
    ownerIdByPipeline.set(pipelineId, ownerId);
    return ownerId;
  };
  const callerOwnerId = ownerIdOf(lowered.pipelineId);
  // #1395 — a `call_pipeline` node may not pin a DEBUG version: it is the
  // editor's throwaway draft, deleted after `DEBUG_RETENTION_DAYS`, so the pin
  // would break silently a week later. Only a LITERAL target can be checked
  // here; a `${}` target is resolved at run time, where a swept callee meets the
  // existing missing-version path.
  // OWNER-SCOPED like `resolvePipeline` below: another owner's version is never
  // classified, so the refusal can never confirm that someone else's id exists.
  // #1600 C0e — nor does one inside an inactive container.
  const switchedOff = switchedOffNodeIds(lowered.nodes, lowered.containers);
  const debugCallees = lowered.nodes
    // #1600 C0c — an inactive call node starts no child (`literalCallTargets`).
    .filter((n) => !switchedOff.has(n.id))
    .map((n) => n.call?.pipelineVersionId)
    .filter((id): id is string => id !== undefined && !id.includes('${'))
    .filter((id) => {
      const calleePipelineId = getPipelineIdForVersion(db, id);
      return (
        calleePipelineId !== null &&
        ownerIdOf(calleePipelineId) === callerOwnerId &&
        isDebugVersion(db, id) === true
      );
    });
  if (debugCallees.length > 0) {
    return {
      ok: false,
      issues: debugCallees.map(
        (id) =>
          `a call_pipeline node cannot call debug version '${id}': debug versions are deleted after a while — call a saved version`,
      ),
    };
  }
  const resolvePipeline: PipelineResolver = (calleeVersionId) => {
    const callee = getPipelineVersion(db, calleeVersionId);
    if (callee === null) return undefined; // gone/never-existed — not analyzable
    const calleeOwnerId = ownerIdOf(callee.pipelineId);
    if (calleeOwnerId !== callerOwnerId) return undefined; // cross-owner — never traverse/echo
    return { nodes: callee.nodes, containers: callee.containers };
  };
  // Reads run BEFORE the transaction below; that is safe because a
  // pipeline_versions row is IMMUTABLE once written (no update path), so a
  // callee's `nodes` cannot change under us. A callee DELETED between this read
  // and the insert is the only race, and a call to a now-gone version is caught
  // at run time by #491's `stalled` backstop, not silently run.

  // THE write gate (#444). Every path that stores a pipeline_versions row —
  // the `POST /api/pipelines/:id/versions` route and the git-import path —
  // funnels through this ONE function, so guarding here binds both BY
  // CONSTRUCTION rather than asking each caller to remember. That matters
  // more than usual here: a version is IMMUTABLE once written (DB triggers
  // RAISE(ABORT) on update), so an invalid doc that gets in can never be
  // repaired, only re-authored — and it reaches the pure reducer, where it
  // stalled the run until #491's backstop, or threw/spun until #487/#488/#493
  // neutralized it.
  //
  // WRITE-PATH ONLY, deliberately: reads never validate. Rows written before
  // this gate existed are still unvalidated, so the reducer's own defences
  // stay load-bearing (defence in depth) — this closes the door, it does not
  // clean the house. #491's `stalled` backstop LANDED and is the complementary
  // answer for those rows: they no longer wedge a run forever, they terminalize
  // as `failure{reason:'stalled'}`. That is containment, NOT a substitute for
  // this gate — a stalled run is still a run the author never wanted.
  //
  // #844 GL3 — the gate is also handed the OWNER's globals (GL-D2), the way it
  // is handed an owner-scoped resolver, and it collects what the doc reads. That
  // list is complete because only a doc with no issues gets past here, and it is
  // stored as the version's `global_reads`, which a run's start check reads.
  // Under #1492's `skipActivityChecks` that means no STRUCTURAL issues: the
  // #1480 check collects no reads, so skipping it cannot leave one out.
  const globals = listOwnerGlobalTypes(db, callerOwnerId);
  const globalReadNames = new Set<string>();
  const issues = validatePipelineDoc(lowered, {
    selfId: id,
    resolvePipeline,
    globals,
    globalReads: globalReadNames,
    ...(opts?.catalog !== undefined ? { catalog: opts.catalog } : {}),
    ...(opts?.skipActivityChecks === true ? { activityChecks: false } : {}),
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, lowered, id, globals, globalReadNames };
}

/**
 * #844 GL3 — the globals version `id` reads (its `global_reads` column), or
 * `null` for a version that does not exist. A pre-GL3 row (SQL NULL) reads none.
 * A column that does not decode THROWS: "reads none" is the fail-open reading
 * of garbage, because a run would then start without the values it reads.
 */
export function getGlobalReads(db: Db, id: string): GlobalRead[] | null {
  const row = db
    .select({ globalReads: pipelineVersions.globalReads })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.id, id))
    .get();
  if (row === undefined) return null;
  if (row.globalReads === null) return [];
  // A plain Error, never the `ZodError` a `.parse` would throw: the error
  // handler answers a `ZodError` with a 400 that blames the REQUEST, and this is
  // the server's own data. So a route answers 500 (details in the log only) and
  // a start is refused as an unexpected fault.
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.globalReads);
  } catch {
    decoded = undefined;
  }
  const parsed = GlobalReadsColumnSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(`pipeline version '${id}' has an unreadable global_reads column`);
  }
  return parsed.data;
}

const GlobalReadsColumnSchema = z.array(GlobalReadSchema);

export function getPipelineVersion(db: Db, id: string): PipelineVersion | null {
  const row = db.select().from(pipelineVersions).where(eq(pipelineVersions.id, id)).get();
  return row ? PipelineVersionSchema.parse(row) : null;
}

/**
 * #5 S6b — the version's PIPELINE identity alone, without parsing the whole
 * (potentially large) doc: the launcher resolves this on every fire and queue
 * drain to key the per-pipeline admission gate, so it must stay a
 * single-column read, not a `PipelineVersionSchema.parse`.
 */
export function getPipelineIdForVersion(db: Db, id: string): string | null {
  const row = db
    .select({ pipelineId: pipelineVersions.pipelineId })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.id, id))
    .get();
  return row?.pipelineId ?? null;
}

/**
 * #1395 OR4 — whether `id` is a DEBUG version (the editor's unsaved draft), or
 * `null` when no such version exists. A one-column read, like
 * `getPipelineIdForVersion`.
 */
export function isDebugVersion(db: Db, id: string): boolean | null {
  const row = db
    .select({ debug: pipelineVersions.debug })
    .from(pipelineVersions)
    .where(eq(pipelineVersions.id, id))
    .get();
  return row?.debug ?? null;
}

/**
 * All SAVED versions of one pipeline, oldest first. Debug versions (#1395) are
 * excluded here, and so from every caller built on this: the versions list, the
 * latest version a trigger binds, the workspace-git working copy and drift,
 * export and import. A debug version is reachable only by its id.
 *
 * `after` (#1507) keeps only the versions numbered above it. Saved versions are
 * numbered `max()+1` inside one synchronous transaction and are never deleted,
 * so a list that holds every number from 1 to N holds every version up to N,
 * and `after=N` is exactly what it lacks. N is that unbroken run, not merely
 * the list's head (`contiguousVersionCeiling`).
 */
export function listPipelineVersions(
  db: Db,
  pipelineId: string,
  opts?: { after?: number },
): PipelineVersion[] {
  const after = opts?.after;
  const rows = db
    .select()
    .from(pipelineVersions)
    .where(
      and(
        eq(pipelineVersions.pipelineId, pipelineId),
        eq(pipelineVersions.debug, false),
        after === undefined ? undefined : gt(pipelineVersions.version, after),
      ),
    )
    .orderBy(asc(pipelineVersions.version))
    .all();
  return rows.map((row) => PipelineVersionSchema.parse(row));
}

/**
 * #1410 OR19 — one SAVED version of a pipeline by its number, or `null`. A Debug
 * numbers in its own sequence (#1395), so it is never what a number names here,
 * as it is never in `listPipelineVersions`.
 */
export function getSavedPipelineVersion(
  db: Db,
  pipelineId: string,
  version: number,
): PipelineVersion | null {
  const row = db
    .select()
    .from(pipelineVersions)
    .where(
      and(
        eq(pipelineVersions.pipelineId, pipelineId),
        eq(pipelineVersions.debug, false),
        eq(pipelineVersions.version, version),
      ),
    )
    .get();
  return row ? PipelineVersionSchema.parse(row) : null;
}

/**
 * #3 G7 — every version `resourceId` owned by `ownerId`, across ALL pipelines
 * (INCLUDING archived) and ALL versions (not just latest). This is the EXACT
 * domain `applyWorkspace` resolves a trigger binding against (its `versionById`
 * is built from the same `listPipelines(db, ownerId)` × `listPipelineVersions`
 * traversal — `listPipelines` has no archived filter). The reconcile PREVIEW
 * passes this set to `classifyWorkspace` so a branch trigger's binding is
 * normalized to resolved space identically on the preview and apply paths; it
 * cannot be derived from the serialized DB snapshot, which carries only the
 * LATEST version per pipeline and omits archived pipelines entirely.
 */
export function listVersionResourceIds(db: Db, ownerId: string): Set<string> {
  return new Set(listOwnedVersionIdentities(db, ownerId).map((row) => row.versionResourceId));
}

/** #1020 — one owned version's identity: its DB id and stable `resourceId`, and
 * the same two for the pipeline that owns it. */
export interface OwnedVersionIdentity {
  versionId: string;
  versionResourceId: string;
  pipelineId: string;
  pipelineResourceId: string;
}

/**
 * #1020 — the identity of EVERY saved version `ownerId` owns, across all
 * pipelines (archived included) in ONE join. `listPipelineVersions` is per
 * pipeline, so every owner-wide view that only needs ids (the preview's ref
 * maps, the trigger-binding domain, the branch's version lookup) used to walk
 * pipeline by pipeline and parse every version's document just to read two
 * columns. Debug versions are excluded, as `listPipelineVersions` excludes them.
 * No document is read or parsed here.
 */
export function listOwnedVersionIdentities(db: Db, ownerId: string): OwnedVersionIdentity[] {
  const rows = db
    .select({
      versionId: pipelineVersions.id,
      versionResourceId: pipelineVersions.resourceId,
      pipelineId: pipelines.id,
      pipelineResourceId: pipelines.resourceId,
    })
    .from(pipelineVersions)
    .innerJoin(pipelines, eq(pipelineVersions.pipelineId, pipelines.id))
    .where(and(eq(pipelines.ownerId, ownerId), eq(pipelineVersions.debug, false)))
    .all();
  const identities: OwnedVersionIdentity[] = [];
  for (const row of rows) {
    // resource_id is nullable in SQL, Zod-enforced NOT NULL; a null row is one
    // the per-pipeline walk would have refused to parse, so it is left out.
    if (row.versionResourceId == null || row.pipelineResourceId == null) continue;
    identities.push({
      versionId: row.versionId,
      versionResourceId: row.versionResourceId,
      pipelineId: row.pipelineId,
      pipelineResourceId: row.pipelineResourceId,
    });
  }
  return identities;
}

/** #1020 — the full rows of the saved versions with these DB ids. The lazy half
 * of `ownedVersionForms`: documents are read and parsed only for the ids asked
 * for. The caller owns the scoping (its ids come from `listOwnedVersionIdentities`). */
export function listPipelineVersionsByIds(
  db: Db,
  versionIds: readonly string[],
): PipelineVersion[] {
  if (versionIds.length === 0) return [];
  const rows = db
    .select()
    .from(pipelineVersions)
    .where(inArray(pipelineVersions.id, [...versionIds]))
    .all();
  return rows.map((row) => PipelineVersionSchema.parse(row));
}

/**
 * The newest version of a pipeline. NOTE: runs/triggers must still bind the
 * specific version id they were created against — this is a convenience
 * lookup for "what would a brand-new trigger bind today", never a "latest"
 * indirection stored anywhere.
 */
export function getLatestPipelineVersion(db: Db, pipelineId: string): PipelineVersion | null {
  // #1410 OR19 — one row, not every version's doc read to keep the last.
  const row = db
    .select()
    .from(pipelineVersions)
    .where(and(eq(pipelineVersions.pipelineId, pipelineId), eq(pipelineVersions.debug, false)))
    .orderBy(desc(pipelineVersions.version))
    .limit(1)
    .get();
  return row ? PipelineVersionSchema.parse(row) : null;
}

/**
 * #904 — the head version's IDENTITY (id + number) and nothing else, or `null`
 * for a pipeline with no versions yet. The CAS basis check on the write path
 * reads this.
 *
 * A two-column read, deliberately, and NOT `getLatestPipelineVersion` above:
 * that one goes through `listPipelineVersions`, which `PipelineVersionSchema
 * .parse`es EVERY version's whole doc — O(versions × doc) on every save, and a
 * single legacy unparseable row would turn an author's save into a 500. Same
 * rule `getPipelineIdForVersion` states for itself: a lookup that needs one
 * column must not pay for, or be broken by, the rest of the row.
 */
export function getHeadVersionRef(
  db: Db,
  pipelineId: string,
): { id: string; version: number } | null {
  const row = db
    .select({ id: pipelineVersions.id, version: pipelineVersions.version })
    .from(pipelineVersions)
    // A Debug is never the head (#1395): the save CAS and the editor's basis are
    // about saved versions only.
    .where(and(eq(pipelineVersions.pipelineId, pipelineId), eq(pipelineVersions.debug, false)))
    .orderBy(desc(pipelineVersions.version))
    .limit(1)
    .get();
  return row ?? null;
}

// No delete for SAVED versions: pipeline_versions rows are referenced by
// triggers (CASCADE) and runs (RESTRICT) — an ad hoc single-version delete would
// either silently take triggers with it or be blocked by historical runs.
// Cleanup, if ever needed, goes through deleting the parent `pipelines` row
// (which cascades) rather than a standalone version-delete API. DEBUG versions
// (#1395) are the one exception, in `repo/debug-versions.ts`; the DB trigger
// (0045) refuses the delete for any other row.
