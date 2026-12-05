import {
  CONTAINER_KIND_LABELS,
  containerMembership,
  implicitRouting,
  scanTemplateRefs,
  type Container,
  type ContainerKind,
  type Edge,
  type ImplicitRouting,
  type Node,
  type Param,
  type VariableDef,
  type GlobalRead,
  type RoutingPartition,
} from '@autonomy-studio/shared';
import { activityLabels } from './activityLabel';
import { validateCanvas } from './canvasDoc';
import { namedList } from '../../lib/namedList';

/**
 * U6d — what a CONTAINER-MEMBERSHIP edit does to the doc, decided before it is
 * applied.
 *
 * The sibling of `connectRules`: those are the rules a connection DRAG is
 * measured against, these are the consequences a membership change is measured
 * against. The difference in POSTURE is deliberate and is the design decision
 * worth reading twice — `connectRules` REFUSES, this only WARNS.
 *
 * A cross-boundary edge is exactly why. Take the commonest doc there is, `a → b`,
 * and ask for a loop around `b`: the edge now has one endpoint inside and one
 * outside, which `validateDoc` refuses. Refusing the membership edit for that
 * reason would make containerising anything already wired IMPOSSIBLE — the only
 * authorable order left would be "delete every edge, create the container, then
 * redraw", and nothing on screen would say so. That is a worse hole than the one
 * U6d exists to close.
 *
 * Warning is safe here in the way it would NOT be for a connection, because a
 * membership edit is REVERSIBLE BY THE SAME CONTROL: the `— none —` option puts
 * the node back, and `deleteContainer` (#748) removes the box while keeping its
 * children. So an edit that leaves the doc invalid is a state the operator can
 * always walk out of, which is what separates it from #748's one-way trap and
 * from #786's un-repairable dangling edge. The validation badge (#444) and
 * `canSave` still stop it reaching an immutable version; this text is what stops
 * the operator being SURPRISED by that.
 */

/** The doc a candidate container edit is measured against. */
export interface ContainerEditDoc {
  nodes: Node[];
  edges: Edge[];
  containers: Container[];
  params: Param[];
  variables: VariableDef[];
  /** #844 GL3 — the workspace's global parameters. */
  globals: readonly GlobalRead[];
}

/**
 * What a doc's routing was, and what the edit makes it. `null` on either side
 * means routing is AUTHORED — the doc has its own edges, so nothing is inferred
 * (or it has too few nodes to have a sequence at all).
 */
export interface RoutingChange {
  from: ImplicitRouting | null;
  to: ImplicitRouting | null;
  /**
   * #877 — on a doc with AUTHORED edges, the ids of nodes with no incident edge
   * whose container changed. Nothing is inferred there (`from`/`to` are `null`),
   * but such a node crosses no boundary, so no validator objects while its
   * readiness flips between "starts immediately" and "waits for the container".
   * Wired nodes are deliberately not listed: containerising connected work
   * changes the root set by design, and warning on it would be noise.
   */
  movedIsolated?: string[];
}

export interface ContainerEditConsequence {
  /**
   * Validation issues the edit ADDS — issues the doc does not already have.
   * Pre-existing ones are tolerated deliberately: an operator repairing a broken
   * doc must not be blocked by the breakage they are repairing.
   *
   * Matched by exact STRING, which over-reports in one case: an issue whose text
   * merely changes (a boundary error gaining `(child of 'Stage 2')` on its far
   * end) reads as new. Kept anyway — the alternative is a coarser key, and a
   * coarser key can MASK a genuinely new issue about the same element, since
   * more than one rule can report the same edge. Over-warning on a doc that is
   * already broken is the safe polarity; silently withholding a warning is not.
   */
  newIssues: string[];
  /**
   * Non-null when the edit changes what the doc's routing is INFERRED from.
   *
   * No VALIDATOR reports this: on an edge-less doc `implicitRouting`
   * synthesises one success chain in add order, but `containers.length > 0`
   * makes it `partitioned` instead (`engine/params.ts`), and `validateDoc`
   * accepts both docs without complaint because the edges it iterates are
   * synthesised, not authored. Saving mints whichever one is current into an
   * immutable version.
   *
   * The canvas is not silent about it — #788's `canvas-advisory` panel
   * (`FlowCanvas`) is a STANDING description of an edge-less graph, and its text
   * changes the moment the first container lands. This is the PRE-HOC half: the
   * panel tells an operator what the graph has become, this tells them what a
   * click is about to do, while they can still decline.
   *
   * HOW FAR IT REACHES, stated rather than left to be discovered: any change to
   * the inferred WALK, not merely to its kind. #840 widened it — the kind-only
   * comparison this replaced was blind to a membership edit on a doc that already
   * had a container, because `implicitRouting` collapsed every such doc to a
   * detail-free `{kind:'partitioned'}` and both sides read the same.
   *
   * A doc with AUTHORED edges compares as `null` on both sides, so nothing is
   * inferred. #877 covers the one move there that surprises: a node with no
   * incident edge changing container (see `RoutingChange.movedIsolated`).
   */
  routingChange: RoutingChange | null;
}

function sameFollows(a: RoutingPartition, b: RoutingPartition): boolean {
  if (a.follows.length !== b.follows.length) return false;
  return a.follows.every((f, i) => {
    const g = b.follows[i]!;
    return f.from === g.from && f.to === g.to && f.scope === g.scope;
  });
}

/**
 * Compile-time backstop for the cost named above: adding a field to
 * `RoutingPartition` without comparing it here would silently WITHHOLD a warning,
 * which is the failure mode this whole ticket exists to end. This map has to gain
 * the key before the type checks, which turns a silent omission into a build
 * error at the one place that must not miss one.
 */
const COMPARED_PARTITION_FIELDS: Record<keyof RoutingPartition, true> = {
  roots: true,
  containerRoots: true,
  follows: true,
};

function samePartition(a: RoutingPartition, b: RoutingPartition): boolean {
  void COMPARED_PARTITION_FIELDS;
  const sameChildren =
    a.containerRoots.length === b.containerRoots.length &&
    a.containerRoots.every((c, i) => {
      const d = b.containerRoots[i]!;
      return (
        c.containerId === d.containerId &&
        c.children.length === d.children.length &&
        c.children.every((id, j) => id === d.children[j])
      );
    });
  return (
    a.roots.length === b.roots.length &&
    a.roots.every((id, i) => id === b.roots[i]) &&
    sameChildren &&
    sameFollows(a, b)
  );
}

/**
 * Field-wise rather than `JSON.stringify(a) === JSON.stringify(b)`, and that is
 * this directory's settled position rather than a preference: `sameContainerConfig`
 * (`canvasStore.ts`) REPLACED exactly that comparison, because it made a "did
 * anything change?" question depend on the key order an unrelated module happened
 * to construct its objects in. The same objection applies here — both operands
 * come from `routingPartition` today, but nothing in the type says they must.
 *
 * (An ordering argument would NOT justify this: stringify is just as
 * order-sensitive over arrays as a field-wise walk. The array ordering is a
 * property of `routingPartition`, pinned by its own tests, not of this function.)
 *
 * There is also no shared deep-equal to reach for — `deepEquals` is module-private
 * to the expression functions. The cost of hand-rolling is stated plainly: a new
 * field on `RoutingPartition` is IGNORED here until someone adds it, which would
 * silently withhold a warning. `samePartition` is the one place to change.
 */
function sameRouting(a: ImplicitRouting | null, b: ImplicitRouting | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'chain' && b.kind === 'chain') {
    return a.order.length === b.order.length && a.order.every((id, i) => id === b.order[i]);
  }
  if (a.kind === 'partitioned' && b.kind === 'partitioned') {
    return samePartition(a.partition, b.partition);
  }
  return false;
}

/**
 * The routing half of a container edit's consequence, on its own.
 *
 * Separate from `containerEditConsequence` because `deleteContainer` needs it and
 * cannot use that function: a delete cascades the container's incident EDGES as
 * well, which a `nextContainers`-only signature cannot express, and #840 warns
 * that feeding it the naive `containers.filter(...)` produces a WRONG warning.
 * Exporting the half it can compose with keeps `confirmDeleteContainer`'s own
 * destruction warning specific, which is the separation this module's tail
 * comment argues for.
 *
 * Deliberately NOT short-circuited on `before.edges.length > 0`. That reads like
 * a free optimisation and would silently kill the case this exists for: a delete
 * whose cascade removes the doc's last authored edge flips routing from authored
 * to an inferred chain.
 */
export function routingChangeBetween(
  before: Pick<ContainerEditDoc, 'nodes' | 'edges' | 'containers'>,
  after: Pick<ContainerEditDoc, 'nodes' | 'edges' | 'containers'>,
): RoutingChange | null {
  const from = implicitRouting(before);
  const to = implicitRouting(after);
  if (!sameRouting(from, to)) return { from, to };
  if (from !== null || to !== null || before.edges.length === 0) return null;
  const wired = new Set<string>();
  for (const e of [...before.edges, ...after.edges]) {
    wired.add(e.from);
    wired.add(e.to);
  }
  const was = containerMembership(before.containers).owner;
  const now = containerMembership(after.containers).owner;
  const movedIsolated = after.nodes
    .filter((n) => !wired.has(n.id) && was.get(n.id) !== now.get(n.id))
    .map((n) => n.id);
  return movedIsolated.length > 0 ? { from, to, movedIsolated } : null;
}

/**
 * What applying `nextContainers` to `doc` would cost.
 *
 * The issue half is deliberately NOT a hand-written rule set: it diffs
 * `validateCanvas` — the canvas's single call site into `validatePipelineDoc`,
 * the same SSOT the save badge and the server's write gate call (#444) — over
 * the current and candidate docs. So it cannot drift
 * from what a save would be refused for, and it covers, without restating any of
 * them, cross-boundary forward edges, a loop or foreach emptied below its
 * one-child rule, nested containers, id collisions and `exitWhen`/`items`
 * expression scope.
 *
 * What it does NOT cover is anything the zod layer refuses instead, because
 * `validatePipelineDoc` runs no schema parse and the server parses the body
 * FIRST. `buildContainer` is where that gap is closed, with `ContainerSchema`.
 */
export function containerEditConsequence(
  doc: ContainerEditDoc,
  nextContainers: Container[],
): ContainerEditConsequence {
  const known = new Set(
    validateCanvas(doc.nodes, doc.edges, doc.containers, doc.params, doc.variables, doc.globals),
  );
  const after = validateCanvas(
    doc.nodes,
    doc.edges,
    nextContainers,
    doc.params,
    doc.variables,
    doc.globals,
  );
  return {
    newIssues: after.filter((issue) => !known.has(issue)),
    routingChange: routingChangeBetween(doc, { ...doc, containers: nextContainers }),
  };
}

/**
 * How each container is NAMED to the operator.
 *
 * The kind carries a document-order ordinal within its kind, because the kind
 * alone cannot answer the question every surface here is asking. A PICKER makes
 * that plainest: an operator choosing between two indistinguishable `stage`
 * options cannot tell which box they are about to join. `connectRules` used to
 * accept the bare kind on the grounds that a refusal is transient feedback about
 * one gesture; #883 ended that split — see below.
 *
 * #883 CLOSED the cost this docblock used to state. The ordinal was not DRAWN on
 * the box, so with two loops on screen "Until 2" identified the option but not the
 * rectangle — U23 narrowed that (the ⚙ button's accessible name carries it, so it
 * was addressable to a screen reader and to a spec) without closing it for a
 * SIGHTED operator. `ContainerNode` now renders this label, so the ordinal names
 * the same rectangle in the picker, on the box, and in every refusal.
 *
 * That makes this the single answer to "which container is this", and every
 * surface naming one is expected to read it: `connectRules.endpointLabel`, the
 * membership picker, `readableIssue`, the ⚙ and ✕ buttons, and the delete
 * confirmation. A surface that falls back to the bare kind is not a smaller
 * version of the name — it is a DIFFERENT name for the same box, which is the
 * defect #883 was filed for.
 *
 * The RUN graph reads it too, since #886 — box and announcement together, which
 * is why it was one change and not two. So no surface that names a container
 * falls back to the bare kind any more, and a new one that did would be showing
 * a DIFFERENT name for the same box rather than a smaller version of this one.
 */
export function containerLabels(containers: Container[]): Map<string, string> {
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  for (const c of containers) {
    const n = (seen.get(c.kind) ?? 0) + 1;
    seen.set(c.kind, n);
    out.set(c.id, `${CONTAINER_KIND_LABELS[c.kind]} ${n}`);
  }
  return out;
}

/**
 * #1597 — the container holding EVERY one of `ids`, or `null` when they are
 * not all in the same one (all outside any container is `null` too). The drag
 * into a box and the context menu's Move into ▸ both read "where is this
 * selection" through here, so they agree on which box is already home.
 */
export function sharedContainer(
  owner: ReadonlyMap<string, string>,
  ids: readonly string[],
): string | null {
  const owners = new Set(ids.map((id) => owner.get(id) ?? null));
  return owners.size === 1 ? ([...owners][0] ?? null) : null;
}

/**
 * The two UNQUOTED location shapes the validator writes, as regex SOURCE so each
 * reader anchors them its own way: `readableIssue` finds a container location
 * anywhere (pass 1) and a node location at index 0 (pass 2); `issueSubject`
 * reads both at index 0 only. One pattern per shape, so the two readers cannot
 * come to disagree about where an id ends.
 *
 * Both stop the id at the first `.` — ids are `z.string().min(1)`, so an
 * imported doc holding both `a` and `a.b` would read an `a.b` location as `a`.
 * Canvas-minted ids (`n_`/`c_` uuids) cannot contain one. `readableIssue` only
 * mis-NAMES in that case; `issuesBySubject` would mis-ATTRIBUTE, so it widens
 * the capture against the doc's real ids (`widenedId`).
 */
const CONTAINER_LOCATION = String.raw`container\.([^.\s]+)\.`;
const NODE_LOCATION = String.raw`nodes?\.([^.\s:]+)(\.?)`;

/**
 * Rewrite a `validatePipelineDoc` message so a human can read it.
 *
 * The validator quotes raw ids, which `newLocalId` mints as
 * `n_7c44a16f-98f1-4958-…`. Surfacing one verbatim reproduces the exact defect
 * `connectRules.endpointLabel` was written for — literally true and unreadable —
 * in its container form. Only the IDENTIFIERS change; the sentence stays the
 * validator's, so this cannot quietly become a second, drifting set of messages.
 *
 * #887 widened that contract by exactly one category, and it is named here
 * because it is a real widening: pass 5 ADDS a parenthetical gloss. It still
 * writes none of the validator's prose and edits none of its text — every word
 * and every expression byte survives — but "only the identifiers change" is no
 * longer the whole rule. Anything beyond naming an id belongs in R3's structured
 * diagnostics, not here.
 *
 * The gloss reaches BOTH callers, which is a decision rather than a consequence
 * of sharing a function. #840's pre-edit confirm dialog (`consequenceMessage`)
 * is where it helps most: the issues a membership edit adds are largely
 * `container.<id>.exitWhen` messages, whose expressions reference nodes by
 * minted id — so the dialog asking "apply this edit?" was quoting a consequence
 * naming a box the operator could not identify.
 *
 * An edge has no name of its own, so it is named by its ENDS, which is how the
 * operator sees it. A quoted token that resolves to nothing (a kind, a word the
 * validator happened to quote) is left exactly as it was.
 *
 * The validator writes an id in FOUR shapes, and each needs its own pass because
 * only one of them is quoted: a leading `container.<id>.` location, a leading
 * `node.<id>`/`nodes.<id>.` one, a brace-wrapped comma list mid-sentence, and a
 * quoted token anywhere. #884 is what a missing pass costs — this function was
 * written against the quoted shape alone, so wiring it into the badge list
 * unchanged would have left the two commonest canvas errors still printing a raw
 * uuid, while looking from the outside like the defect had been fixed.
 *
 * Those four shapes are the id shapes the validator RENDERS, and they take
 * passes 1-4. Pass 5 is not a fifth shape: it is the same id in a place none of
 * those passes may touch — inside the operator's own expression — which is why
 * it glosses instead.
 *
 * DISPLAY ONLY, and it must stay at the render site. SIX callers read these
 * strings STRUCTURALLY, and the enumeration is what keeps them safe:
 * `ContainerPanel` filters them by matching `container '<id>'` as a raw
 * substring (`ContainerPanel.tsx:143`); the expression-insert probe takes a set
 * difference against a baseline (`PipelineCanvas.tsx:1572`,
 * `!baseline.includes(issue)`) — in the very file that
 * now calls this function; `containerEditConsequence` below diffs two issue sets
 * by exact string (`!known.has(issue)`); and `expressionInsert.insertModeFor`
 * does the same against a whole-doc baseline (`expressionInsert.ts:77`);
 * `nodePolicyIssues` (`canvasDoc.ts`) matches a node's policy prefix; and
 * `issuesBySubject` below (#863) reads the leading location to attribute an
 * issue to its node, container or edge. All six read the RAW strings rather
 * than the mapped list, which is what keeps them correct; moving this rewrite
 * inside `validateCanvas` would silently break every one of them.
 */
/**
 * The CONTAINER labels need no quoting treatment of their own, for a reason worth
 * writing down rather than leaving to be re-derived: `containerLabels` mints
 * `` `${CONTAINER_KIND_LABELS[c.kind]} ${n}` `` from a fixed map rather than free
 * text, so it cannot carry a separator at all. They go through `namedList` anyway
 * because both kinds of label flow through the same `label()` lookup.
 */
export function readableIssue(
  issue: string,
  nodes: Node[],
  edges: Edge[],
  containers: Container[],
): string {
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const labels = containerLabels(containers);
  const nodeLabels = activityLabels(nodes);
  const label = (id: string): string | undefined => nodeLabels.get(id) ?? labels.get(id);
  // COUPLING: every pass below reads the validator's MESSAGE FORMAT, not a
  // structured field, so a change to how `validateExitWhen`/`validateForeachItems`
  // (packages/shared/src/engine/params.ts) render a location silently degrades this
  // to raw uuids rather than breaking a type. The pass-1 regex keys on the
  // `container.<id>.` PREFIX only, so it covers both `.exitWhen` and `.items`
  // without naming either; `containerRules.test.ts` pins that prefix. If you change
  // the `where` string in either validator, change this with it.
  //
  // Pass 1 exists because those two build their location as
  // `container.<id>.exitWhen` — the id UNQUOTED, so the quoted-token pass below
  // cannot see it. Those two fields are the ONLY container config the New-container
  // form authors, which makes this the first error a beginner meets: without this
  // pass it arrives as a bare uuid, the exact defect the rest of this function
  // exists to prevent.
  const located = issue.replace(
    new RegExp(`\\b${CONTAINER_LOCATION}`, 'g'),
    (whole, id: string) => {
      const l = labels.get(id);
      return l === undefined ? whole : `container '${l}' `;
    },
  );
  // Pass 2 — the NODE half of pass 1, and the reason #884 could not be closed by
  // wiring this function into the badge list unchanged. Every node location in
  // `params.ts` carries the id UNQUOTED too, in two shapes: `node.<id>.<field>`
  // (`:2335` condition, `:2411` message, `:2433`, `:2475`) and a bare `node.<id>`
  // with no field (`:2005`, `:2010`, `:2501`, `:2530`, `:2547`, `:2588`-`:2649`),
  // plus a PLURAL `nodes.<id>.config.…` (`:2676`, `:2770`). Together those are the
  // commonest issue a canvas author meets — a bad ref in a config field — so
  // without this pass the badge list would still have shown a raw uuid.
  //
  // ANCHORED at index 0, and that is load-bearing rather than an optimisation:
  // a `${nodes.<id>.…}` reference appears in the BODY of those same messages
  // (`:3846` output, `:3875` status) and is the operator's own expression text — the literal
  // string they must go and edit. Rewriting it would hand them a sentence telling
  // them to fix an expression that does not appear in their config. Every message
  // is built `${where}: …` with `where` first, so the location is always at 0.
  //
  // The trailing dot is captured rather than required because the two shapes
  // punctuate differently: consuming `node.<id>.` leaves `config.url: …` needing a
  // separating space, while consuming a bare `node.<id>` leaves `: …`, which must
  // NOT gain one.
  const nodeLocated = located.replace(
    new RegExp(`^${NODE_LOCATION}`),
    (whole, id: string, dot: string) => {
      const l = nodeLabels.get(id);
      return l === undefined ? whole : `node '${l}'${dot === '' ? '' : ' '}`;
    },
  );
  // Pass 3 — `forwardCycleErrors` (`params.ts:2930`, message at `:2964`) is the one that names
  // ids in NEITHER of the other two shapes: a brace-wrapped comma list, unquoted
  // and mid-sentence (`forward cycle detected involving {n_7c…, n_9c…}`). It is
  // also among the most reachable authoring errors, so leaving it would have
  // falsified this ticket's acceptance on the very doc it was written for.
  //
  // It is NOT the only `{…}` in the message space, and the safety here is stated
  // precisely rather than claimed as structural. A `${…}` expression body matches
  // too, as does prose like `params.ts:2704`'s `an array of {role, content} turns`.
  // Neither is rewritten because no comma-split token in them EQUALS an id — and
  // when nothing resolves, the branch below returns the original substring, so the
  // result is byte-identical rather than merely equivalent. That is data-dependent
  // (a container literally named `role` would be rewritten in that prose), and it
  // is unreachable for canvas-minted ids, which are always `n_`/`c_` uuids.
  const listed = nodeLocated.replace(/\{([^{}]*)\}/g, (whole, body: string) => {
    const parts = body.split(', ');
    const named = parts.map((id) => label(id) ?? id);
    /* The byte-identity test compares the RAW labels, never the quoted ones.
       Quoting first would make every token differ from its source and rewrite
       arbitrary prose that merely happens to be brace-wrapped — the `{role,
       content}` class this pass's docblock promises to leave alone. */
    return named.some((name, i) => name !== parts[i]) ? `{${namedList(named)}}` : whole;
  });
  // Pass 4 — the quoted shape, and the ONLY pass that is global and unanchored.
  // That is deliberate but asymmetric with pass 2, so it is written down: a quoted
  // id appears mid-sentence in real messages (`child '<id>'`, `edge '<id>'`), so it
  // cannot be anchored. The cost is that a quoted token that happens to EQUAL an
  // id is rewritten wherever it sits, including inside an expression body. Not
  // reachable on canvas-minted ids for the same reason as pass 3.
  const quoted = listed.replace(/'([^']+)'/g, (whole, id: string) => {
    const direct = label(id);
    if (direct !== undefined) return `'${direct}'`;
    const edge = edgeById.get(id);
    if (edge === undefined) return whole;
    return `'${label(edge.from) ?? edge.from} → ${label(edge.to) ?? edge.to}'`;
  });
  // Pass 5 — #887, and the ONLY pass that does not rewrite. It ADDS a
  // parenthetical after a `${…}` span, leaving the span byte-identical.
  //
  // The other four passes exist because a location is the validator's own
  // rendering of an id. An expression body is NOT: it is the string the operator
  // has to go and edit, so pass 2 is anchored precisely to keep out of it, and
  // `${nodes.HTTP request 2.output.body}` would name something that appears
  // nowhere in their config and is not valid syntax. The cost was that the
  // commonest reference error named one end the way the canvas draws it and the
  // other as a raw uuid — and the uuid is usually MACHINE-inserted, spliced in by
  // U8a's expression picker, so the operator never typed it and cannot recognise
  // it. Glossing is the way to name both ends without touching the text:
  //
  //   node 'HTTP request 1' config.url: ${nodes.n_7c4….output.body} (HTTP
  //   request 2) does not name an upstream node (…)
  //
  // The gloss is deliberately UNCONDITIONAL where it resolves, including on the
  // two message shapes that also quote the id (`:3823` "declares no output",
  // `:3869` "is not settled here"), where pass 4 has already turned the quoted
  // copy into the name. That reads redundantly — `${nodes.n_7c….status} (Deploy)
  // is not settled here — 'Deploy' may still be running` — and the redundancy is
  // the POINT: binding the uuid to the name is exactly what the reader cannot do
  // for themselves, and suppressing it would leave the one message where the
  // binding is spelled out looking like the one message that forgot to gloss.
  //
  // BOUNDARIES COME FROM `scanTemplateRefs`, NOT A REGEX, and that is
  // load-bearing rather than tidiness. A `${…}` body may legally contain `}`
  // inside a string literal — `findRefEnd`'s own docblock uses
  // `default(params.a, "b}c")` — so a `\$\{[^}]*\}` regex closes the span early,
  // at the brace inside the literal, and splices the gloss INTO the operator's
  // string. That corrupts the exact text this pass exists to preserve. Reusing
  // the engine's scanner (the SSOT `substitute` and `validateRefs` share) makes
  // that unrepresentable.
  //
  // Input is NOT `protectEscapes`d, unlike `substitute`'s, and the reason is
  // specific: the round trip is LOSSY for a display caller. `restoreEscapes`
  // maps the sentinel back to `${`, not to `$${` — correct for SUBSTITUTION,
  // where an escape is meant to resolve to a literal delimiter, and wrong here,
  // where the operator's text must come back byte-for-byte. `ESC` is not
  // exported either, so protecting cannot be undone by hand. (Indices would have
  // been fine — `scanTemplateRefs` documents that a splicing caller slices the
  // PROTECTED string — so the offsets are not what rules this out.)
  //
  // The escape is handled positionally instead: a `${` preceded by a `$` is a
  // LITERAL the operator escaped, not a reference, so it is skipped below.
  //
  // That skip is load-bearing, not belt-and-braces, and the reasoning it replaces
  // was wrong. "A stray opener can only cost a spurious parenthetical, never a
  // rewrite, because the gloss is appended after the closing `}`" assumes the `}`
  // the scanner returns is the REAL one. A spurious opener can desync quote
  // parity and make it not be: in `$${x " and ${default(nodes.x.output.v,
  // "b}c")}`, the scan opens at the second `$`, the lone `"` consumes the
  // literal's OPENING quote, and the `}` inside `"b}c"` reads as unquoted — so
  // the gloss lands inside the operator's string. Skipping the escaped opener
  // closes that, and no other route to it exists: `scanTemplateRefs` only becomes
  // quote-aware INSIDE a body, so a stray quote before a span cannot desync it,
  // and an unbalanced quote within one makes `findRefEnd` return -1, which drops
  // the gloss rather than misplacing it.
  //
  // Skipping is also what the escape MEANS. `$${nodes.x.output.y}` is text the
  // operator asked to be shown literally; it references nothing, so there is
  // nothing to name.
  //
  // The residual cost, stated because the skip does not remove it: an escaped
  // opener still CONSUMES the scan, so a real reference sharing a message with
  // one — `$${a ${nodes.x.output.y}` — loses its gloss. That is the append-only
  // failure this pass is designed to fail into (a missing name, never a wrong or
  // misplaced one), and it takes a message mixing an escape with a live
  // reference, which no validator emits today.
  // `unterminatedAt` is deliberately not read. `scanTemplateRefs` CAUTIONS a
  // caller against splicing `matches` without it, because a splicing caller would
  // silently truncate its output at the unterminated opener. That does not bind an
  // APPEND-ONLY caller: every span before the opener is still glossed, and the
  // malformed tail is emitted verbatim rather than dropped.
  const spans = scanTemplateRefs(quoted).matches;
  let glossed = quoted;
  // RIGHT-TO-LEFT so an earlier span's indices survive a later span's splice.
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i];
    if (span === undefined) continue;
    if (quoted[span.start - 1] === '$') continue; // an escaped `$${` — see above
    const names: string[] = [];
    // `${nodes.…}` is a node and never a container (`refRoot` maps the `nodes`
    // namespace to `nodeOutput`/`nodeStatus` alone), so this resolves through
    // `nodeLabels` rather than the container-inclusive `label`. Scanning the body
    // rather than anchoring at it also covers a COMPOSED reference —
    // `${default(nodes.x.output.v, "fb")}` — which `params.ts:3707` emits from
    // the author's own `expr.source`.
    //
    // TEXTUAL, not parsed, and the costs of that are bounded and stated. A node
    // id MENTIONED inside a string literal (`default(a, "nodes.n_d…")`) glosses
    // as though it were a reference, and a bracketed root (`${nodes["n_d"]…}`)
    // never matches `nodes.` at all, so it is missed. Parsing instead would need
    // `parseExpr` in a try/catch, because the bodies a validator quotes are
    // exactly the malformed ones — a worse trade for a display gloss.
    //
    // The char class excludes `[`/`]` so an INDEXED root (`${nodes.n_d[0]}`)
    // still yields `n_d` rather than `n_d[0]`, and the leading `(?:^|[^\w.])`
    // keeps `nodes.` from matching mid-path, so `${params.nodes.x}` is not read
    // as a node reference.
    for (const m of span.body.matchAll(/(?:^|[^\w.])nodes\.([^.}[\]\s,)]+)/g)) {
      const l = nodeLabels.get(m[1] as string);
      if (l !== undefined && !names.includes(l)) names.push(l);
    }
    if (names.length === 0) continue;
    const after = span.end + 1;
    glossed = `${glossed.slice(0, after)} (${namedList(names)})${glossed.slice(after)}`;
  }
  return glossed;
}

/** What a validator message is ABOUT — the element that has to change to clear it. */
export type IssueSubject = { kind: 'node' | 'container' | 'edge'; id: string };

/**
 * The QUOTED leading locations. The lead phrase is what makes the quoted id the
 * subject: the same `node '<id>'` mid-sentence (`… — node '<id>' has secure
 * outputs`) names the PRODUCER a consumer's ref was refused against, which is
 * why nothing here is read past index 0.
 */
const QUOTED_SUBJECT = /^(duplicate node id|node|container id|container|back-edge|edge) '([^']+)'/;

const QUOTED_KIND: Record<string, IssueSubject['kind']> = {
  'duplicate node id': 'node',
  node: 'node',
  'container id': 'container',
  container: 'container',
  'back-edge': 'edge',
  edge: 'edge',
};

/**
 * #863 — the element a RAW `validateCanvas`/`policyIssues` message is about, or
 * `undefined` when it has no single one.
 *
 * Only the LEADING location is read, because every per-element message is built
 * `${where}: …` with `where` first — the premise `readableIssue`'s pass 2 is
 * anchored on. Everything after it is prose or the operator's own expression,
 * where an id names some OTHER element: a `${nodes.<X>.output…}` producer, a
 * `child '<id>'`, a colliding container. Attributing on those would badge the
 * wrong box.
 *
 * `undefined` covers the messages with no one subject — a param's default, the
 * forward-cycle brace list (every member is equally the cause), a call-graph
 * refusal naming pipeline VERSIONS — and they stay where they always were: the
 * canvas's badge list, which lists every issue whether attributed or not.
 *
 * This reads the MESSAGE FORMAT, not a structured field (R3, deferred, is what
 * would replace it), and it must be handed the RAW string: `readableIssue`
 * swaps ids for names, after which nothing here can match.
 */
export function issueSubject(issue: string): IssueSubject | undefined {
  return locate(issue)?.subject;
}

/** `issueSubject`, plus whether the id was QUOTED — only an unquoted one can be cut short. */
function locate(issue: string): { subject: IssueSubject; quoted: boolean } | undefined {
  const node = new RegExp(`^${NODE_LOCATION}`).exec(issue);
  if (node) return { subject: { kind: 'node', id: node[1]! }, quoted: false };
  const container = new RegExp(`^${CONTAINER_LOCATION}`).exec(issue);
  if (container) return { subject: { kind: 'container', id: container[1]! }, quoted: false };
  const quoted = QUOTED_SUBJECT.exec(issue);
  if (quoted) return { subject: { kind: QUOTED_KIND[quoted[1]!]!, id: quoted[2]! }, quoted: true };
  return undefined;
}

/**
 * The longest real id that the location in `raw` actually spells, starting from
 * the regex's capture. The capture stops at the first `.`, so for a doc holding
 * both `a` and `a.b` the location `nodes.a.b.config…` captures `a`; this reads
 * on past the `.` against the ids that exist and returns `a.b`. An id counts
 * only if the location ends right after it (`.`, `:`, `[`, space or the end).
 */
function widenedId(raw: string, captured: string, ids: ReadonlySet<string>): string {
  // The capture follows the location's `node.`/`nodes.`/`container.` prefix,
  // which is the first `.` in the string.
  const at = raw.indexOf('.') + 1;
  let best = captured;
  for (const id of ids) {
    if (id.length <= best.length || !id.startsWith(`${captured}.`)) continue;
    if (!raw.startsWith(id, at)) continue;
    const next = raw.charAt(at + id.length);
    if (next === '' || next === '.' || next === ':' || next === '[' || next === ' ') best = id;
  }
  return best;
}

/** The map key for a subject — kinds are separate namespaces here, whatever the doc says. */
export function subjectKey(kind: IssueSubject['kind'], id: string): string {
  return `${kind}:${id}`;
}

/** One attributed issue: the raw string (for structural readers) and the text to show. */
export interface SubjectIssue {
  raw: string;
  text: string;
}

/**
 * #863 — issues grouped by the element they are about (`subjectKey`).
 *
 * Takes each issue already PAIRED with its `readableIssue` text, so the canvas
 * rewrites every message once for both surfaces that show it — the full list
 * and the subject's own — and the two cannot word one issue differently.
 *
 * A subject id that names nothing of that kind in the doc is dropped from the
 * map rather than guessed at — the message is still in the canvas's full list,
 * so an unattributed issue loses nothing but its badge.
 */
export function issuesBySubject(
  issues: readonly SubjectIssue[],
  nodes: readonly Node[],
  edges: readonly Edge[],
  containers: readonly Container[],
): Map<string, SubjectIssue[]> {
  const exists: Record<IssueSubject['kind'], Set<string>> = {
    node: new Set(nodes.map((n) => n.id)),
    container: new Set(containers.map((c) => c.id)),
    edge: new Set(edges.map((e) => e.id)),
  };
  const out = new Map<string, SubjectIssue[]>();
  for (const issue of issues) {
    const located = locate(issue.raw);
    if (located === undefined) continue;
    const { subject, quoted } = located;
    const ids = exists[subject.kind];
    const id = quoted ? subject.id : widenedId(issue.raw, subject.id, ids);
    if (!ids.has(id)) continue;
    const key = subjectKey(subject.kind, id);
    const list = out.get(key);
    if (list) list.push(issue);
    else out.set(key, [issue]);
  }
  return out;
}

/**
 * How many things an enumerating routing sentence spells out before it
 * summarises the rest. Shared by the canvas advisory panel (#788) and the
 * confirmation dialog (#881) so the two cannot truncate differently. A list that
 * grows without bound stops being an advisory and becomes occlusion — and in a
 * modal the operator must read to proceed, it is worse. Six makes the ORDER
 * concrete; the count beside it keeps the total honest.
 */
export const IMPLICIT_CHAIN_PREVIEW = 6;

/**
 * Names an id the way the canvas box carries it: an activity by its
 * `activityLabels` ordinal, a container by its `containerLabels` one, and an id
 * that is neither (a stale view) as the raw id rather than an invented name.
 */
export function routingNamer(
  nodes: readonly Node[],
  containers: readonly Container[],
): (id: string) => string {
  const nodeLabels = activityLabels(nodes);
  const containerNames = containerLabels([...containers]);
  return (id) => nodeLabels.get(id) ?? containerNames.get(id) ?? id;
}

/**
 * How a routing change is put to the operator, or `null` when there is none.
 *
 * The two arms that carry identity (#881) NAME what the edit leaves running —
 * the sequence, or the parallel roots — through `name`, truncated at
 * `IMPLICIT_CHAIN_PREVIEW` like the advisory panel. Only the resulting state is
 * enumerated, not a before/after diff: the confirmation is a modal the operator
 * must read to proceed, so it has the lower word budget, and "what starts where"
 * is the part the flat node list cannot show. The `movedIsolated` and
 * `to === null` arms carry no ordering to name and stay qualitative.
 *
 * `name` must resolve against the doc AFTER the edit (its containers can be new).
 *
 * Every arm also ends on what SAVING does, because that is the real cost: the
 * inferred routing is minted into the next version, and a version is immutable.
 */
export function routingSentence(
  change: RoutingChange | null,
  name: (id: string) => string,
): string | null {
  if (change === null) return null;
  const { from, to } = change;
  if (change.movedIsolated && change.movedIsolated.length > 0 && from === null && to === null) {
    return (
      'Some moved activities have no edges, so nothing orders them: outside a container they ' +
      'start immediately, and inside one they wait until that container starts. This edit ' +
      'changes which, so what runs when changes. Saving mints it into the next version.'
    );
  }
  // DEFENSIVE, and reachable from no caller today: `to === null` needs the
  // candidate doc to author edges, which `containerEditConsequence` never adds
  // and `cascadeDeleteContainer` only removes — so every real call with a
  // non-null `from` also has a non-null `to`. Kept because this function is
  // EXPORTED and a future caller (an undo, an import-into-canvas) could produce
  // it, and returning nothing there would be the silent withholding this whole
  // ticket is about. Pinned by a direct unit test rather than left unexercised.
  if (to === null) {
    return (
      'This pipeline now authors its own edges, so its routing is no longer inferred from the ' +
      'order activities were added. Saving mints the authored routing into the next version.'
    );
  }
  if (to.kind === 'chain') {
    return (
      'This pipeline has no authored edges, so its routing is inferred: the activities ' +
      `run as one sequence, in the order they were added: ${previewList(to.order, name, ' → ')}. ` +
      "Saving mints that as the next version's routing."
    );
  }
  const starts = startsSentence(to.partition.roots, name);
  if (from?.kind === 'partitioned') {
    return (
      'This pipeline has no authored edges, so its routing is inferred from the order activities ' +
      'were added, and its containers split that into parallel roots. This edit changes that ' +
      'inferred routing — which activities start in parallel, and what runs inside each ' +
      `container. ${starts} Saving mints the changed routing into the next version.`
    );
  }
  return (
    'This pipeline has no authored edges, so its routing is inferred from the order ' +
    `activities were added. A container splits that single sequence into parallel roots. ${starts} ` +
    'Saving mints the split routing into the next version.'
  );
}

/** Up to `IMPLICIT_CHAIN_PREVIEW` names joined by `sep`, then "+N more". */
function previewList(ids: readonly string[], name: (id: string) => string, sep: string): string {
  const shown = ids.slice(0, IMPLICIT_CHAIN_PREVIEW).map(name);
  const text = sep === ', ' ? namedList(shown) : shown.join(sep);
  const more = ids.length - IMPLICIT_CHAIN_PREVIEW;
  return more > 0 ? `${text} +${more} more` : text;
}

/**
 * What STARTS after the edit — not the whole graph; things after a root still
 * run. One root is branched on, since "1 things start in parallel" claims
 * parallelism where there is none.
 */
function startsSentence(roots: readonly string[], name: (id: string) => string): string {
  if (roots.length === 1) return `It then starts at ${name(roots[0]!)}.`;
  return `${roots.length} things then start in parallel: ${previewList(roots, name, ', ')}.`;
}

/**
 * The confirmation an edit needs before it is applied, or `null` when it costs
 * nothing worth interrupting for.
 *
 * Composed fresh from live state at the moment of the click and handed straight
 * to the confirmation dialog — as its BODY, under the caller's question
 * (`containerEditQuestion`) — so there is exactly ONE evaluation and no stored
 * message to go stale — the failure mode `FlowCanvas`'s refusal panel documents (a
 * frozen `role="alert"` naming an activity the operator has since deleted).
 *
 * `nextContainers`, not the current ones, label the issues: a brand-new
 * container appears only in the candidate doc, and an issue naming it would
 * otherwise fall back to its raw uuid.
 *
 * `recovery` is a PARAMETER because the way back out is not the same for both
 * edits, and one hard-coded sentence was actively wrong. "Set the activity back
 * to — none —" undoes a membership change, but following it after CREATING a
 * loop around a wired activity swaps one unsavable doc for a worse one: the loop
 * is left with no children (`makes no progress`) and its `exitWhen` now names a
 * node outside it. The way out of a create is deleting the container. A
 * confirmation that names a recovery which does not recover is worse than one
 * that names none.
 */
export function consequenceMessage(
  consequence: ContainerEditConsequence,
  nodes: Node[],
  edges: Edge[],
  nextContainers: Container[],
  recovery: string,
): string | null {
  const parts: string[] = [];
  const routing = routingSentence(
    consequence.routingChange,
    routingNamer(nodes, nextContainers),
  );
  if (routing !== null) parts.push(routing);

  if (consequence.newIssues.length > 0) {
    const lines = consequence.newIssues.map(
      (issue) => `• ${readableIssue(issue, nodes, edges, nextContainers)}`,
    );
    parts.push(
      'This edit leaves the pipeline unsavable until it is fixed:\n' +
        lines.join('\n') +
        `\n\n${recovery}`,
    );
  }
  if (parts.length === 0) return null;
  // #1397 — the body only. The dialog's title is the question, and it is the
  // caller's (`containerEditQuestion`): a body that ended "Apply it anyway?"
  // would put a paragraph of consequences where the title goes.
  return parts.join('\n\n');
}

/**
 * The confirmation a container edit needs, or `null` when there is nothing to
 * ask. `question` leads it and becomes the dialog's title ("Move 2 activities
 * into ForEach 1?"); the consequences follow as its body.
 *
 * #1397 — this used to ASK (`window.confirm`) and return the answer. It is a
 * pure builder now, and each caller asks through `useConfirm`: an in-app dialog
 * is asynchronous, so the asking belongs to a component, and a helper that
 * reached for `window` could not be one. `null` must stay a synchronous
 * short-circuit at the call site — an edit with nothing to confirm applies at
 * once, without waiting a microtask for a dialog that never opens.
 *
 * Hoisted out of U6d's node-panel Container section when U23 added the second
 * call site; that section is gone (#1597), and the drag and the canvas context
 * menu now share one caller in `FlowCanvas` (`moveIntoContainer`).
 * A copy would have been the cheaper edit and the wrong one: this gate decides
 * whether an edit that makes the pipeline UNSAVABLE goes through, and two
 * copies of that decision can drift into disagreeing about what counts — the
 * one thing a pre-hoc warning must never do. One function, one behaviour, every
 * kind of container edit.
 *
 * `deleteContainer`'s own confirmation (`FlowCanvas.confirmDeleteContainer`) is
 * NOT a caller and should not become one: it warns about what deleting destroys
 * — settings, edges, `${item}` references — which is not a diff of the
 * validator's issues, and folding the two would make each one vaguer.
 */
export function containerEditQuestion(
  doc: ContainerEditDoc,
  nextContainers: Container[],
  recovery: string,
  question: string,
): string | null {
  const body = consequenceMessage(
    containerEditConsequence(doc, nextContainers),
    doc.nodes,
    doc.edges,
    nextContainers,
    recovery,
  );
  return body === null ? null : `${question}\n\n${body}`;
}

/**
 * How a container-edit confirmation's action button is drawn. The LABEL is the
 * caller's, because it names the act ("Move", "Take it out"). Nothing is
 * destroyed and Undo takes it back, so not the danger colour
 * (`ConfirmRequest.tone`).
 */
export const CONTAINER_EDIT_TONE = 'primary' as const;

/**
 * "a Stage", "a ForEach", "an Until" — a container kind's title with its
 * article, for the questions that name one. The titles are the palette's
 * (`CONTAINER_KIND_LABELS`), so a leading vowel letter is the whole rule.
 */
export function withArticle(title: string): string {
  return `${/^[aeiou]/i.test(title) ? 'an' : 'a'} ${title}`;
}

/**
 * #1420 — the confirmation adding a NEW EMPTY container needs (the palette's
 * click and drop), or `null` when there is nothing to ask. A pure builder, for
 * the reason `containerEditQuestion` is one.
 *
 * Only the ROUTING half of `containerEditQuestion`. The validator half would
 * fire on every add: an empty loop/foreach is born failing `validateDoc` by
 * construction (no child, no items yet), so a dialog listing what the operator
 * is about to fill in would be noise — and Undo takes the box back. Routing is
 * not noise: the first container on an edge-less graph turns its inferred chain
 * into parallel partitions (`implicitRouting`), which changes what a run does.
 */
export function newContainerQuestion(
  doc: Pick<ContainerEditDoc, 'nodes' | 'edges' | 'containers'>,
  kind: ContainerKind,
  title: string,
): string | null {
  const next = {
    ...doc,
    // A probe, never stored: `\u0000` cannot occur in a minted local id.
    containers: [...doc.containers, { id: '\u0000probe', kind, children: [] }],
  };
  const routing = routingSentence(
    routingChangeBetween(doc, next),
    routingNamer(next.nodes, next.containers),
  );
  return routing === null ? null : `Add ${withArticle(title)} container?\n\n${routing}`;
}

/** The action button a new-container confirmation draws (`newContainerQuestion`). */
export const NEW_CONTAINER_CONFIRM = {
  confirmLabel: 'Add container',
  // Adding a box is a container edit, and drawn like one.
  tone: CONTAINER_EDIT_TONE,
} as const;

/**
 * Do two `issuesBySubject` results say the same thing — the same subjects, each
 * with the same messages in the same order? Lets the canvas keep one map
 * identity across recomputes that changed nothing (see its use in
 * `PipelineCanvas`).
 */
export function sameAttribution(
  a: ReadonlyMap<string, readonly SubjectIssue[]>,
  b: ReadonlyMap<string, readonly SubjectIssue[]>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, list] of a) {
    const other = b.get(key);
    if (other === undefined || other.length !== list.length) return false;
    if (list.some((issue, i) => issue.raw !== other[i]!.raw || issue.text !== other[i]!.text)) {
      return false;
    }
  }
  return true;
}
