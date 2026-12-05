import {
  COPY_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  DELETE_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
  SCRIPT_NON_QUERY_BLOCK,
  StrictContainerSchema,
  StrictNodeSchema,
  isInactive,
  validatePipelineDoc,
  type ConnectionPublic,
  type Container,
  type Edge,
  type Node,
  type Output,
  type GlobalRead,
  type ValidateDocOptions,
  type Param,
  type VariableDef,
} from '@autonomy-studio/shared';
import type { PipelineVersionWrite } from '../../api/pipelines';

/**
 * Build the `POST .../versions` body for a canvas save — entirely from WORKING
 * state. `catalogVersion` is deliberately omitted: the server defaults it to the
 * current catalog, re-stamping the doc on save.
 *
 * Every field here was once read off `loaded` (the version the canvas was opened
 * on) because no UI could edit it, and each in turn became a PARAMETER as its
 * editor landed — `containers` in #746, `params`/`outputs` in U16. That
 * migration is the whole point of this function's shape, and the failure it
 * fixes is the same each time: a carry-forward that outlives its "no UI yet"
 * premise silently DISCARDS the operator's edits. In #746 the canvas could
 * delete an enclosed activity and the save body still listed it as a container
 * child, because membership came from the opened version rather than the graph
 * on screen. A param edited on screen would have been dropped identically.
 *
 * With `params`/`outputs` moved, NOTHING is carried forward any more, so the
 * `loaded` parameter is gone: every field of the body now comes from the store.
 * `loaded` keeps its other jobs in the store (the rebase basis for Save, and the
 * un-lowered record of what the server stored) — it is just no longer a source
 * of doc content.
 */
export function toVersionBody(
  nodes: Node[],
  edges: Edge[],
  containers: Container[],
  params: Param[],
  outputs: Output[],
  // #844 V1 — carried from the store before any editor exists (V3 adds one):
  // a version can already declare variables through the API or a git import,
  // and a body without them would have the write schema default them to `[]`.
  variables: VariableDef[],
  // #1 F8a — the General tab's fields. Positional like the rest: a transposed
  // string and array do not type-check.
  description: string,
  annotations: string[],
  // #904 — the version this write is based on (`canvasStore.loaded`), or `null`
  // for "this pipeline has no versions yet". A REQUIRED parameter, deliberately
  // not an optional one defaulting to `null`: a caller that forgets it must
  // fail to compile rather than silently send the one value that is a real
  // assertion about the server's state. The server refuses a write whose basis
  // is not the current head (`StaleWriteError`), which is what stops a second
  // author's save from orphaning the first's off the head.
  basedOnVersionId: string | null,
): PipelineVersionWrite {
  return {
    params,
    outputs,
    variables,
    description,
    annotations,
    containers,
    nodes,
    edges,
    basedOnVersionId,
  };
}

/**
 * #844 GL4 — the workspace's globals as the validator's name → type map. ONE
 * builder, so the save badges and the expression picker's catalog judge a
 * `${global.x}` against the same map.
 */
export function globalTypes(globals: readonly GlobalRead[]): Pick<ValidateDocOptions, 'globals'> {
  return { globals: new Map(globals.map((g) => [g.name, g.type])) };
}

/**
 * The save-time validation badges. Delegates to `validatePipelineDoc`, the
 * shared SSOT — which is the SAME function the server's write gate calls
 * (#444), so a badge the canvas shows is exactly what a save would be refused
 * for, by construction rather than by two call sites staying in step.
 */
export function validateCanvas(
  nodes: Node[],
  edges: Edge[],
  containers: Container[],
  params: Param[],
  variables: VariableDef[],
  globals: readonly GlobalRead[],
  advisories?: string[],
): string[] {
  // #844 V2 — `variables` is REQUIRED here: without it every `${vars.x}` read
  // would badge as undeclared though the server accepts it, and the expression
  // picker (which probes candidates through this) would drop every variable.
  // #844 GL3 — `globals` (the workspace's) is required for the same reason: the
  // server's gate is handed the owner's globals, and any badge blocks Save.
  // #1669 — `advisories`, when passed, collects the warnings that never block.
  // #1236 — no `selfId` / `resolvePipeline`, on purpose: a save mints a fresh
  // version id, so no node can name the version being authored (the server's own
  // `selfId` can never match either), and the loaded version is an older one a
  // call may legally target. The call-graph DEPTH check needs a resolver — see
  // the #1236 PR for why that is not built here.
  return validatePipelineDoc(
    { params, nodes, edges, containers, variables },
    { ...globalTypes(globals), ...(advisories !== undefined ? { advisories } : {}) },
  );
}

/**
 * #1312 — the write SCHEMA's refusals of a node's `policy`, as save badges.
 *
 * Kept OUT of `validateCanvas` for the reason `nameIssues` is: that function is
 * exactly `validatePipelineDoc`, the server's doc gate, and these rules belong to
 * a different gate — `StrictNodeSchema` on the write body (an interval with no
 * retry, the timeout typo ceiling, unknown keys). Without them a policy the
 * editor let through would reach the save's client-side parse and surface as a
 * raw ZodError instead of a badge that names the node.
 *
 * Read through `StrictNodeSchema.shape.policy`, so the rules are the schema's
 * own and nothing here restates a bound.
 */
export function policyIssues(nodes: Node[]): string[] {
  const schema = StrictNodeSchema.shape.policy;
  return nodes.flatMap((n) => {
    if (n.policy === undefined) return [];
    const check = schema.safeParse(n.policy);
    if (check.success) return [];
    // An unknown key has an empty path; `policy.: …` would be noise.
    return check.error.issues.map((issue) =>
      issue.path.length === 0
        ? `node '${n.id}': policy: ${issue.message}`
        : `node '${n.id}': policy.${issue.path.join('.')}: ${issue.message}`,
    );
  });
}

/**
 * #1600 OR41 C0b — `policyIssues`' twin for an activity's description: an
 * over-long one (an import or the API can carry it past the field's
 * `maxLength`) becomes a badge naming the node instead of a raw ZodError at
 * save. Read through `StrictNodeSchema.shape.description`, so the bound and the
 * words are the schema's own.
 */
export function descriptionIssues(nodes: Node[]): string[] {
  const schema = StrictNodeSchema.shape.description;
  return nodes.flatMap((n) => {
    const check = schema.safeParse(n.description);
    return check.success
      ? []
      : check.error.issues.map((issue) => `node '${n.id}': description: ${issue.message}`);
  });
}

/**
 * #1600 OR41 C1b — a Copy · Files as-is whose sink connection, or whose source
 * when After copy deletes or moves, does not allow writes (C9a: and a Delete
 * whose connection does not). The run refuses it
 * (`runFilesCopy`), so the author hears it here first. Above all for a stored
 * Copy file or Move file, which opens as this type (`lowerRetiredTypes`), or a
 * stored Delete file, which opens as Delete (C9b), while its connection never
 * needed the permission. C6c — and either Copy mode whose session log goes to a
 * folder with no log connection, or one that does not allow writes. A warning,
 * not an issue: the
 * connection is a separate, mutable row, and the run checks it at dispatch. A
 * `${}` or unknown connection id is skipped, as only the run knows it.
 * C10a — and a Script with a Non-query block on a sqlite connection that does
 * not allow writes.
 */
export function writeAccessWarnings(
  nodes: Node[],
  connections: readonly ConnectionPublic[],
): string[] {
  const byId = new Map(connections.map((c) => [c.id, c]));
  const readOnly = (id: string | undefined) => {
    const c = id === undefined ? undefined : byId.get(id);
    return c?.kind === 'fs' && c.config['writable'] !== true ? c : undefined;
  };
  return nodes.flatMap((n) => {
    if (isInactive(n)) return [];
    // #1600 OR41 C9a — Delete removes files on its one connection (`runDelete`).
    if (n.type === DELETE_ACTIVITY_TYPE) {
      const c = readOnly(n.connectionId);
      return c === undefined
        ? []
        : [
            `node '${n.id}': the connection '${c.name}' does not allow writes, which a delete needs`,
          ];
    }
    // #1600 OR41 C10a — a Script with a Non-query block opens its store to
    // write, and the run refuses a connection that does not allow it.
    if (n.type === SCRIPT_ACTIVITY_TYPE) {
      const c = n.connectionId === undefined ? undefined : byId.get(n.connectionId);
      const blocks: unknown[] = Array.isArray(n.config['blocks']) ? n.config['blocks'] : [];
      const writes = blocks.some(
        (b) =>
          typeof b === 'object' &&
          b !== null &&
          (b as { type?: unknown }).type === SCRIPT_NON_QUERY_BLOCK,
      );
      return writes &&
        (c?.kind === 'sqlite' || c?.kind === 'postgres') &&
        c.config['writable'] !== true
        ? [
            `node '${n.id}': the connection '${c.name}' does not allow writes, which a Non-query block needs`,
          ]
        : [];
    }
    if (n.type !== COPY_FILES_ACTIVITY_TYPE && n.type !== COPY_ACTIVITY_TYPE) return [];
    // #1600 OR41 C6c-1a — a folder log is written through its own connection,
    // and the run refuses one that is missing or read-only before it copies. A
    // `${}` Write to is not judged here: only the run knows it. C6c-1b — a rows
    // Copy's too; its fs source is only read and its sink is a database.
    const toFolder = n.config['logLevel'] !== 'off' && n.config['logTo'] === 'folder';
    const logEnd = n.connectionIds?.log;
    const log = toFolder ? readOnly(logEnd) : undefined;
    const logWarnings = !toFolder
      ? []
      : logEnd === undefined
        ? [`node '${n.id}': the session log is written to a folder, and no log connection is bound`]
        : log === undefined
          ? []
          : [
              `node '${n.id}': the log connection '${log.name}' does not allow writes, which a folder log needs`,
            ];
    if (n.type === COPY_ACTIVITY_TYPE) return logWarnings;
    const sink = readOnly(n.connectionIds?.sink);
    const removes = n.config['afterCopy'] === 'delete' || n.config['afterCopy'] === 'move';
    const source = removes ? readOnly(n.connectionIds?.source) : undefined;
    return [
      ...(sink === undefined
        ? []
        : [
            `node '${n.id}': the sink connection '${sink.name}' does not allow writes, which a files copy needs`,
          ]),
      ...(source === undefined || source === sink
        ? []
        : [
            `node '${n.id}': After copy removes the source, which needs writes allowed on the source connection '${source.name}'`,
          ]),
      ...logWarnings,
    ];
  });
}

/**
 * #1600 OR41 C0d — the same twin for an activity's user properties: a sixth
 * row, an empty or duplicate name, or over-long text becomes a badge naming the
 * node and the row, read through `StrictNodeSchema.shape.userProperties`. The
 * row is its index (`userProperties[1].name`), as the ref check names it.
 * #1673 — and a container's, under its own `container '<id>'` subject.
 */
export function userPropertiesIssues(nodes: Node[], containers: Container[] = []): string[] {
  const owners = [
    ...nodes.map((n) => ({
      subject: `node '${n.id}'`,
      schema: StrictNodeSchema.shape.userProperties,
      rows: n.userProperties,
    })),
    ...containers.map((c) => ({
      subject: `container '${c.id}'`,
      schema: StrictContainerSchema.shape.userProperties,
      rows: c.userProperties,
    })),
  ];
  return owners.flatMap(({ subject, schema, rows }) => {
    const check = schema.safeParse(rows);
    return check.success
      ? []
      : check.error.issues.map((issue) => {
          const [row, ...field] = issue.path;
          const where =
            row === undefined
              ? 'userProperties'
              : `userProperties[${String(row)}]${field.map((f) => `.${String(f)}`).join('')}`;
          return `${subject}: ${where}: ${issue.message}`;
        });
  });
}

/**
 * #1312 — the issues the node panel's policy section explains: this node's own
 * policy refusals, and every downstream ref refused because this node's outputs
 * are secure — or those of a container it sits in, which a secure child makes
 * secure (`secureOutputIdsOf`).
 *
 * COUPLING: this reads the validators' MESSAGE FORMAT on the UNREWRITTEN strings
 * (`readableIssue` swaps the quoted ids for names, after which nothing here can
 * match). `canvasDoc.test.ts` runs the real validator against these prefixes, so
 * a reworded `validateSecurePolicy` or ref refusal fails there, not silently here.
 */
export function nodePolicyIssues(
  issues: string[],
  nodeId: string,
  containerIds: string[],
): string[] {
  const secureOwners = [nodeId, ...containerIds];
  return issues.filter(
    (issue) =>
      isOwnPolicyIssue(issue, nodeId) ||
      secureOwners.some((id) => issue.includes(`node '${id}' has secure outputs`)),
  );
}

/**
 * Is this RAW issue a refusal of `nodeId`'s own `policy`? `PolicyEditor` lists
 * these beside the fields that cause them, so the node panel's issue list
 * (#863) leaves them out rather than showing the same line twice.
 */
export function isOwnPolicyIssue(issue: string, nodeId: string): boolean {
  return issue.startsWith(`node '${nodeId}': policy`);
}

/**
 * The containers `nodeId` sits in. A secure child makes its container secure
 * (`secureOutputIdsOf`), so a ref refused against the container is this node's
 * policy at work. One level only, because containers do not nest: a container's
 * `children` are node ids, and `validateDoc` refuses any that is not a node.
 */
export function enclosingContainers(nodeId: string, containers: Container[]): string[] {
  return containers.filter((c) => c.children.includes(nodeId)).map((c) => c.id);
}

/** What can stand between the canvas and a save. */
export interface SaveControlContext {
  /** A save already in flight. */
  saving: boolean;
  /** Has the canvas finished loading the pipeline it is showing? */
  ready: boolean;
  /** The validation badges — `[]` is a doc the write gate would accept. */
  issues: string[];
  /** The version being previewed, or `null` when the working graph is on screen. */
  previewing: number | null;
}

/**
 * Why a save is refused, or `null` when it can go ahead.
 *
 * The SINGLE authority on that question as of #1141, which is the point of it.
 * Two buttons save the working graph — the toolbar's Save and the conflict
 * banner's override — and each used to write the refusal terms out by hand.
 * They agreed only by the author having typed the same list twice, and one of
 * them had not: the override omitted `issues`, so the one path that escaped the
 * badge gate was also the one whose failure was unreadable. An invalid doc
 * reached `PipelineVersionWriteSchema.parse` in `api/pipelines.ts`, which throws
 * synchronously, and the canvas printed `Save failed: <raw ZodError>` where a
 * legible diagnostic belongs. Deriving both the `disabled` and the `title` from
 * this one function is what makes that class of drift unrepresentable.
 *
 * The order mirrors `undoDisabledReason` and `arrangeDisabledReason` — busy,
 * then previewing, then not-ready, then the control's own availability — so the
 * three neighbouring controls answer in one grammar rather than three.
 *
 * NOT refused for an ARCHIVED pipeline, matching `arrangeDisabledReason`'s note:
 * archiving is enforced by the server (409) and announced by the page's own
 * banner, and this predicate has never taken an `archived` argument.
 *
 * Deliberately pure, so it is testable without mounting ReactFlow in jsdom.
 */
export function saveDisabledReason({
  saving,
  ready,
  issues,
  previewing,
}: SaveControlContext): string | null {
  if (saving) return 'Wait for the save in flight to finish.';
  // Save writes the WORKING graph, which is not what is on screen while a
  // version is previewed — it would mint a version of something the operator
  // cannot see.
  if (previewing !== null) return 'Leave the preview to save your working graph.';
  if (!ready) return 'Wait for the pipeline to load.';
  // Says how many and where they are, rather than restating them: the badge
  // list already names each one, and its own copy is
  // "N validation issue(s) — fix these to save." Named by its panel, not by a
  // direction: since #1393 it is the dock's Problems column, which is below the
  // toolbar but beside the properties.
  if (issues.length > 0)
    return `Fix the ${String(issues.length)} validation issue(s) in the Problems panel to save.`;
  return null;
}

/**
 * Whether a doc is savable, ignoring anything the SCREEN is doing. Gated on
 * `issues` as of #444: the server REFUSES an invalid doc, so an enabled Save
 * would just round-trip to a 400. The server remains the real gate — this only
 * spares the author a pointless request.
 *
 * DERIVED from `saveDisabledReason` as of #1141 rather than restating its terms,
 * so a rule added there can never be missing here. Passes `previewing: null`
 * because a preview is a property of the screen rather than of the document.
 *
 * That leaves it with NO render-site caller — both buttons need the reason, not
 * the boolean, so both read `saveDisabledReason` directly. It survives as the
 * document-level form, which is what the store tests assert through on purpose:
 * their subject is "the operator gets Save back" (#746), and the boolean is that
 * claim, where an empty `issues` array is only its mechanism. Folding it into
 * those call sites would trade four legible assertions for the same expression
 * written out four times — the exact shape this ticket removed from the JSX.
 */
export function canSave(args: { saving: boolean; ready: boolean; issues: string[] }): boolean {
  return saveDisabledReason({ ...args, previewing: null }) === null;
}
