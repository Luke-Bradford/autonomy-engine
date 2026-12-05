import { describe, expect, it } from 'vitest';
import type { Container, Edge, Node } from '@autonomy-studio/shared';
import {
  consequenceMessage,
  containerEditConsequence,
  containerEditQuestion,
  containerLabels,
  issueSubject,
  issuesBySubject,
  newContainerQuestion,
  withArticle,
  readableIssue,
  routingChangeBetween,
  sameAttribution,
  routingSentence,
  subjectKey,
  type ContainerEditDoc,
} from './containerRules';
import { policyIssues, validateCanvas } from './canvasDoc';

const A: Node = {
  id: 'n_a',
  type: 'http_request',
  config: { url: 'https://example.test/x' },
  position: { x: 0, y: 0 },
};
const B: Node = {
  id: 'n_b',
  type: 'llm_call',
  config: { prompt: 'p' },
  position: { x: 100, y: 0 },
};
/** An activity the catalog does not know — the label falls back to its type. */
const C: Node = { id: 'n_c', type: 'not_in_catalog', config: {}, position: { x: 200, y: 0 } };

function doc(overrides: Partial<ContainerEditDoc> = {}): ContainerEditDoc {
  return {
    nodes: [A, B, C],
    edges: [],
    containers: [],
    params: [],
    variables: [],
    globals: [],
    ...overrides,
  };
}

const D: Node = {
  id: 'n_d',
  type: 'http_request',
  config: { url: 'https://example.test/x' },
  position: { x: 300, y: 0 },
};

const AB: Edge = { id: 'e_ab', from: 'n_a', to: 'n_b', on: 'success' };
const STAGE: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];

describe('containerEditConsequence', () => {
  it('reports nothing for an edit that costs nothing', () => {
    // Two nodes already wired, both joining one stage: no boundary is crossed and
    // the routing is authored, so there is nothing to warn about.
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_a', 'n_b'] }];
    const c = containerEditConsequence(doc({ edges: [AB] }), next);
    expect(c.newIssues).toEqual([]);
    expect(c.routingChange).toBeNull();
  });

  it('reports the boundary issue a half-enclosed edge introduces', () => {
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];
    const c = containerEditConsequence(doc({ edges: [AB] }), next);
    expect(c.newIssues).toHaveLength(1);
    expect(c.newIssues[0]).toContain('crosses a container boundary');
  });

  it('reports the one-child rule when a loop is emptied', () => {
    const before: Container[] = [
      { id: 'loop_1', kind: 'loop', children: ['n_a'], exitWhen: '${true}' },
    ];
    const next: Container[] = [{ id: 'loop_1', kind: 'loop', children: [], exitWhen: '${true}' }];
    const c = containerEditConsequence(doc({ containers: before }), next);
    expect(c.newIssues.some((i) => i.includes('makes no progress'))).toBe(true);
  });

  it('tolerates an issue the doc ALREADY has, so a broken doc can still be repaired', () => {
    // A phantom child is an existing issue. Moving an UNRELATED node into a new
    // stage must not be reported as though this edit caused it.
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_ghost'] }];
    const next: Container[] = [...before, { id: 'stage_2', kind: 'stage', children: ['n_a'] }];
    const c = containerEditConsequence(doc({ containers: before }), next);
    expect(c.newIssues).toEqual([]);
  });

  /**
   * The consequence NO validator reports: on an edge-less doc `implicitRouting`
   * synthesises one success chain, and a container turns that into parallel
   * roots. `validateDoc` accepts both docs and says nothing.
   */
  it('reports the implicit-routing flip the first container causes', () => {
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];
    const c = containerEditConsequence(doc(), next);
    expect(c.newIssues).toEqual([]);
    expect(c.routingChange?.from).toEqual({ kind: 'chain', order: ['n_a', 'n_b', 'n_c'] });
    expect(c.routingChange?.to?.kind).toBe('partitioned');
  });

  it('reports no routing change once the doc has authored edges', () => {
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_a', 'n_b'] }];
    expect(containerEditConsequence(doc({ edges: [AB] }), next).routingChange).toBeNull();
  });

  /**
   * #877 — the ticket's own case. `b` has no incident edge, so moving it into a
   * container crosses no boundary and validates clean, yet it stops starting
   * immediately and waits for the stage.
   */
  it('reports an edge-less node joining a container on a doc with authored edges (#877)', () => {
    const wired: Edge = { id: 'e_a_stage', from: 'n_a', to: 'stage_1', on: 'success' };
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_c'] }];
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_c', 'n_b'] }];
    const c = containerEditConsequence(doc({ containers: before, edges: [wired] }), next);
    expect(c.newIssues).toEqual([]);
    expect(c.routingChange?.movedIsolated).toEqual(['n_b']);
  });

  it('reports an edge-less node leaving a container on a doc with authored edges (#877)', () => {
    const wired: Edge = { id: 'e_a_stage', from: 'n_a', to: 'stage_1', on: 'success' };
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b', 'n_c'] }];
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_c'] }];
    const c = containerEditConsequence(doc({ containers: before, edges: [wired] }), next);
    expect(c.routingChange?.movedIsolated).toEqual(['n_b']);
  });

  it('says what a moved edge-less node now waits for (#877)', () => {
    const msg = routingSentence({ from: null, to: null, movedIsolated: ['n_b'] }, (id) => id);
    expect(msg).toContain('no edges');
    expect(msg).toContain('Saving mints');
  });

  /**
   * #840 case 1 — the edit that used to fire NOTHING. Both sides are
   * `partitioned`, so the old kind-only comparison saw no change; what actually
   * changed is that `n_c` left the stage's body, which under a loop or foreach is
   * the difference between running once per round and running once.
   */
  it('reports a membership move on a doc that ALREADY has a container', () => {
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b', 'n_c'] }];
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];
    const change = containerEditConsequence(doc({ containers: before }), next).routingChange;
    expect(change).not.toBeNull();
    expect(change?.from?.kind).toBe('partitioned');
    expect(change?.to?.kind).toBe('partitioned');
  });

  /**
   * A pure REORDER of `children` is not a routing change — same members, same
   * buckets, same walk — and must not raise a dialog, or the warning becomes
   * noise the operator learns to dismiss.
   *
   * The fixture is four nodes for a reason. With three, the stage holds exactly
   * one container-root and exactly one follow, so a projection that DID leak
   * `children` order still emits one-element arrays that compare equal — the
   * test passes whether or not the property holds. Measured on the first version
   * of this test, which is why it is written out here: with `n_b` and `n_d` both
   * container-roots, the emitted `children` is `['n_b','n_d']` under one order
   * and `['n_d','n_b']` under the other unless the projection walks `doc.nodes`.
   */
  it('reports nothing for a pure reorder of a container’s children', () => {
    const four = { nodes: [A, B, C, D] };
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b', 'n_d'] }];
    const next: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_d', 'n_b'] }];
    const change = containerEditConsequence(
      doc({ ...four, containers: before }),
      next,
    ).routingChange;
    expect(change).toBeNull();
  });
});

/**
 * #840 case 2 — `deleteContainer`'s edit does not come through
 * `containerEditConsequence` (it cascades EDGES too, which that function's
 * `nextContainers`-only signature cannot express), so the routing half is
 * exported separately for it to compose with its own destruction warning.
 * `containerRules` deliberately keeps the two confirmations apart.
 */
describe('routingChangeBetween', () => {
  const withStage: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];

  it('is null when the walk is unchanged', () => {
    expect(
      routingChangeBetween(doc({ containers: withStage }), doc({ containers: withStage })),
    ).toBeNull();
  });

  it('reports the flip back to a chain when the LAST container goes', () => {
    const change = routingChangeBetween(doc({ containers: withStage }), doc());
    expect(change?.from?.kind).toBe('partitioned');
    expect(change?.to).toEqual({ kind: 'chain', order: ['n_a', 'n_b', 'n_c'] });
  });

  it('reports a delete that is NOT of the last container', () => {
    // The ticket emphasises the last-container case, but a non-last delete moves
    // that container's children to the top level, which changes the walk too.
    const two: Container[] = [
      { id: 'stage_1', kind: 'stage', children: ['n_b'] },
      { id: 'stage_2', kind: 'stage', children: ['n_c'] },
    ];
    expect(
      routingChangeBetween(doc({ containers: two }), doc({ containers: [two[1]!] })),
    ).not.toBeNull();
  });

  /**
   * The delete CASCADE can remove the doc's last authored edge, which flips
   * routing from authored (`null`) to an inferred chain. So the comparison must
   * NOT short-circuit on `edges.length > 0`: that guard reads like an
   * optimisation and would silently kill this case.
   */
  it('reports routing becoming inferred when the cascade removes the last authored edge', () => {
    const wired: Edge = { id: 'e_a_stage', from: 'n_a', to: 'stage_1', on: 'success' };
    const change = routingChangeBetween(
      doc({ containers: withStage, edges: [wired] }),
      doc({ containers: [], edges: [] }),
    );
    expect(change?.from).toBeNull();
    expect(change?.to?.kind).toBe('chain');
  });
});

/**
 * The DEFENSIVE arm, tested directly because no caller can reach it: an edit
 * that gives a doc authored edges would stop routing being inferred at all.
 * `routingSentence` is exported, so "unreachable today" is a property of the
 * current callers rather than of the function — and an exported branch that has
 * never once been executed is where a typo lives forever.
 */
describe('routingSentence', () => {
  it('is null when nothing changed', () => {
    expect(routingSentence(null, (id) => id)).toBeNull();
  });

  it('states routing ceasing to be inferred, if a caller ever produces that', () => {
    const msg = routingSentence(
      { from: { kind: 'chain', order: ['n_a', 'n_b'] }, to: null },
      (id) => id,
    );
    expect(msg).toContain('no longer inferred');
    expect(msg).toContain('Saving mints');
  });
});

describe('containerLabels', () => {
  it('numbers containers within their kind, in document order', () => {
    const labels = containerLabels([
      { id: 'c_1', kind: 'stage', children: [] },
      { id: 'c_2', kind: 'loop', children: [], exitWhen: '${true}' },
      { id: 'c_3', kind: 'stage', children: [] },
    ]);
    expect(labels.get('c_1')).toBe('Stage 1');
    expect(labels.get('c_2')).toBe('Until 1');
    expect(labels.get('c_3')).toBe('Stage 2');
  });
});

describe('readableIssue', () => {
  const containers: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];

  it('names a node by its activity, not by its minted id', () => {
    const out = readableIssue(
      `container 'stage_1': child 'n_a' is not a node in this pipeline`,
      [A, B, C],
      [],
      containers,
    );
    expect(out).toBe(`container 'Stage 1': child 'HTTP request 1' is not a node in this pipeline`);
  });

  it('names an edge by its ENDS, since an edge has no name of its own', () => {
    const out = readableIssue(
      `edge 'e_ab': crosses a container boundary`,
      [A, B, C],
      [AB],
      containers,
    );
    expect(out).toBe(`edge 'HTTP request 1 → LLM call 1': crosses a container boundary`);
  });

  /**
   * #878 — the defect this whole function exists to prevent, in its last form.
   * Before `activityLabels`, an issue naming two `http_request` nodes rendered
   * one word twice: literally true, and no more actionable than the two uuids it
   * replaced.
   */
  it('tells two activities of the SAME type apart', () => {
    const out = readableIssue(`edge 'n_a' → 'n_d' is broken`, [A, B, C, D], [], containers);
    expect(out).toBe(`edge 'HTTP request 1' → 'HTTP request 2' is broken`);
  });

  it('leaves a quoted token that resolves to nothing exactly as it was', () => {
    const out = readableIssue(`container 'unknown': something about 'stage'`, [A], [], containers);
    expect(out).toBe(`container 'unknown': something about 'stage'`);
  });

  /**
   * `exitWhen` and `items` are the only container config the New-container form
   * authors, and their validator writes the id UNQUOTED — so this is the first
   * error a beginner meets, and it arrived as a bare uuid until this pass existed.
   */
  it('rewrites the validator’s unquoted container.<id>.<field> location too', () => {
    const out = readableIssue(
      'container.stage_1.exitWhen: ${nodes.x.status} does not name an upstream node',
      [A],
      [],
      containers,
    );
    expect(out).toBe(
      "container 'Stage 1' exitWhen: ${nodes.x.status} does not name an upstream node",
    );
  });

  it('falls back to the raw type for an activity the catalog does not know', () => {
    const out = readableIssue(`node 'n_c' is broken`, [C], [], []);
    expect(out).toBe(`node 'not_in_catalog 1' is broken`);
  });

  /**
   * #884 — the NODE half of the unquoted-location pass, and the reason this
   * function could not simply be pointed at the badge list. The if/fail/filter and
   * wait validators write `node.<id>.<field>` (`params.ts:2475`), so a bad
   * reference in a config field carried a raw uuid straight through the two passes
   * that existed before. (`scanNodeRefs` writes the PLURAL `nodes.<id>.config.…`
   * for an activity's own config — covered separately below.)
   */
  it('rewrites the unquoted node.<id>.<field> location', () => {
    const out = readableIssue(
      'node.n_a.condition: ${nodes.ghost.output.body} does not name an upstream node',
      [A, B, C],
      [],
      containers,
    );
    expect(out).toBe(
      "node 'HTTP request 1' condition: ${nodes.ghost.output.body} does not name an upstream node",
    );
  });

  /**
   * The operator's OWN expression text, and the reason the location pass is
   * anchored at index 0.
   *
   * THE FIXTURE IS THE TEST. An earlier version of this case used a NODE-located
   * message, and was vacuous: `String.replace` with a non-global regex rewrites
   * only the FIRST match, and in that message the first `nodes.` occurrence IS the
   * location — so dropping the `^` changed nothing and the whole suite stayed
   * green. The anchor is only load-bearing when the first occurrence is in the
   * BODY, which needs a message located somewhere other than a node. A
   * CONTAINER-located one is the real shape: `validateExitWhen` writes
   * `container.<id>.exitWhen` and the operator's own `exitWhen` expression follows
   * it. Without the anchor that expression is corrupted into
   * `${node 'HTTP request 1' output.done}` — a string that appears nowhere in
   * their config and is not even valid expression syntax.
   */
  it('never REWRITES a ${nodes.<id>...} reference in the message BODY', () => {
    const out = readableIssue(
      'container.stage_1.exitWhen: ${nodes.n_a.output.done} does not name an upstream node',
      [A, B, C, D],
      [],
      containers,
    );
    // The span survives byte-identical — the property the anchor exists for.
    // #887's gloss is APPENDED after it and changes none of it.
    expect(out).toBe(
      "container 'Stage 1' exitWhen: ${nodes.n_a.output.done} (“HTTP request 1”) " +
        'does not name an upstream node',
    );
  });

  /**
   * The same protection for the shape that has NO location at all — the forward
   * cycle message opens on prose, so an unanchored pass would find its first
   * `nodes.` wherever one happened to appear.
   */
  it('rewrites nothing node-shaped in a message that has no location prefix', () => {
    const msg = 'the graph is unsound near ${nodes.n_a.output.done}';
    // Every byte of the original survives — the unanchored pass would have
    // corrupted the body; #887's gloss only ever adds after it.
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(`${msg} (“HTTP request 1”)`);
  });

  /**
   * The dot-less shape (`node.<id>:`, `params.ts:2501` and ten others) is the
   * majority of node locations, and it punctuates differently: consuming the id
   * must NOT leave a space before the colon.
   */
  it('rewrites a bare node.<id> location without stranding a space before the colon', () => {
    const out = readableIssue('node.n_a: connectionParams have no effect', [A], [], []);
    expect(out).toBe("node 'HTTP request 1': connectionParams have no effect");
  });

  it('rewrites the PLURAL nodes.<id>.config location the LLM validators write', () => {
    const out = readableIssue('nodes.n_a.config.history: must be an array', [A], [], []);
    expect(out).toBe("node 'HTTP request 1' config.history: must be an array");
  });

  it('leaves a location whose id resolves to nothing exactly as it was', () => {
    expect(readableIssue('node.n_gone.config.url: broken', [A], [], [])).toBe(
      'node.n_gone.config.url: broken',
    );
  });

  /**
   * `forwardCycleErrors` (`params.ts:2930`, message at `:2964`) names its ids in a third shape — a
   * brace-wrapped comma list, unquoted and mid-sentence — which neither location
   * pass nor the quoted pass can see. A forward cycle is among the most reachable
   * authoring errors, so this was the other message that would have reached the
   * badge list as raw uuids.
   */
  it('names every id in a brace-wrapped cycle list', () => {
    const out = readableIssue(
      'forward cycle detected involving {n_a, n_d, stage_1} — the forward graph must be a DAG',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      'forward cycle detected involving {“HTTP request 1”, “HTTP request 2”, “Stage 1”} — ' +
        'the forward graph must be a DAG',
    );
  });

  /**
   * #909 — the reason those names are QUOTED at all.
   *
   * `activityLabel` falls back to the raw `type` for an activity the catalog does
   * not know, and `NodeSchema.type` is an unconstrained `z.string().min(1)`, so
   * an IMPORTED doc can carry one containing the very separator these lists are
   * joined on. Unquoted, one name rendered as two, with nothing marking which —
   * and both list sites did it, which is why the fix had to be one convention
   * applied to both rather than a patch at the site that raised it.
   *
   * Not reachable from this canvas: no catalog title contains a comma. That
   * is why the fixture has to import a type nothing registers.
   */
  const COMMA: Node = {
    id: 'n_comma',
    type: 'legacy, imported',
    config: {},
    position: { x: 0, y: 0 },
  };

  it('keeps a comma-BEARING name readable as one name, in the brace list', () => {
    const out = readableIssue(
      'forward cycle detected involving {n_comma, n_a} — the forward graph must be a DAG',
      [COMMA, A],
      [],
      [],
    );
    expect(out).toContain('{“legacy, imported 1”, “HTTP request 1”}');
  });

  it('keeps a comma-BEARING name readable as one name, in the expression gloss', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${nodes.n_comma.output.v} does not name an upstream node',
      [COMMA, A],
      [],
      [],
    );
    expect(out).toContain('(“legacy, imported 1”)');
  });

  /**
   * #887 — the commonest reference error named ONE end by the drawn name and the
   * other by a raw uuid. Pass 5 names both without editing either: the `${…}`
   * span is byte-identical and the name arrives as a parenthetical after it.
   *
   * Glossing rather than rewriting is the whole point — `${nodes.HTTP request
   * 2.output.body}` would name a string that is in nobody's config and is not
   * valid syntax.
   */
  it('glosses a node reference INSIDE an expression, leaving the expression byte-identical', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${nodes.n_d.output.body} does not name an upstream node ' +
        '(a self, downstream, or unrelated node has no output here)',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      "node 'HTTP request 1' config.url: ${nodes.n_d.output.body} (“HTTP request 2”) " +
        'does not name an upstream node (a self, downstream, or unrelated node has no output here)',
    );
  });

  /**
   * A `${…}` body may legally contain `}` inside a string literal — `findRefEnd`
   * closes the span at the first UNQUOTED brace, its own docblock citing
   * `default(params.a, "b}c")`.
   *
   * This is the case that makes `scanTemplateRefs` load-bearing rather than
   * tidy. A `\$\{[^}]*\}` regex closes the span early, at the brace inside the
   * literal, and splices the gloss INTO the operator's string — corrupting the
   * exact text pass 5 exists to preserve. The gloss must land after the REAL
   * closing brace.
   */
  it('finds the true span end when a string literal inside it contains a brace', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${default(nodes.n_d.output.body, "{}")} is not guaranteed here',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      'node \'HTTP request 1\' config.url: ${default(nodes.n_d.output.body, "{}")} ' +
        '(“HTTP request 2”) is not guaranteed here',
    );
  });

  /** A composed reference is still a reference — `params.ts:3707` emits the author's own source. */
  it('glosses a composed reference, and no longer leaves the expression wholly alone', () => {
    const msg = 'nodes.n_a.config.url: ${default(nodes.n_d.output.body, "x")} is malformed';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg
        .replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url")
        .replace('"x")}', '"x")} (“HTTP request 2”)'),
    );
  });

  /**
   * The carve-out that keeps this honest, and that
   * `e2e/canvas-issue-legibility.spec.ts` depends on: an id naming nothing on the
   * canvas has no name to gloss, so the message is returned untouched rather than
   * annotated with a guess.
   */
  it('adds no gloss when the referenced id resolves to nothing', () => {
    const msg = 'nodes.n_a.config.url: ${nodes.ghost.output.body} does not name an upstream node';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg.replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url"),
    );
  });

  it('leaves a non-node expression root alone', () => {
    const msg = 'nodes.n_a.config.url: ${params.endpoint} is malformed';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg.replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url"),
    );
  });

  it('glosses every span in a message, not just the first', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${nodes.n_b.output.v} and ${nodes.n_d.output.v} are both unreachable',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      "node 'HTTP request 1' config.url: ${nodes.n_b.output.v} (“LLM call 1”) and " +
        '${nodes.n_d.output.v} (“HTTP request 2”) are both unreachable',
    );
  });

  it('names every distinct node a single span references', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${default(nodes.n_b.output.v, nodes.n_d.output.v)} is malformed',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toContain('(“LLM call 1”, “HTTP request 2”)');
  });

  /**
   * The redundancy, pinned DELIBERATELY.
   *
   * The `.status` message quotes the id a second time, and pass 4 has already
   * turned that copy into the name — so the gloss repeats it. That is kept
   * because binding the uuid to the name is precisely what the reader cannot do
   * unaided; suppressing it here would make the one message that spells the
   * binding out look like the one message that forgot to gloss.
   */
  it('glosses the .status shape too, redundantly with the quoted pass and on purpose', () => {
    const out = readableIssue(
      "nodes.n_a.config.url: ${nodes.n_d.status} is not settled here — 'n_d' may still be running",
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      "node 'HTTP request 1' config.url: ${nodes.n_d.status} (“HTTP request 2”) is not " +
        "settled here — 'HTTP request 2' may still be running",
    );
  });

  /**
   * `$${` is the operator ESCAPING the delimiter — the text is literal and
   * references nothing, so there is nothing to name.
   *
   * Skipping it is also the one thing standing between this pass and the
   * corruption it was written to avoid, which is why the ugly case below is
   * pinned rather than merely reasoned about. `scanTemplateRefs` is only
   * quote-aware INSIDE a body, so an escaped opener starts a scan one character
   * early; a lone `"` after it then consumes the REAL span's opening quote, and
   * the `}` inside that string literal reads as the closing brace. Without the
   * skip the gloss splices into the operator's literal.
   */
  it('adds nothing to an ESCAPED $${…}, which references nothing', () => {
    const msg = 'nodes.n_a.config.url: $${nodes.n_d.output.body} is literal text';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg.replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url"),
    );
  });

  it('never splices into a string literal when an escaped opener desyncs quote parity', () => {
    const msg = '$${x " and ${default(nodes.n_d.output.v, "b}c")} tail';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(msg);
  });

  /** `\bnodes\.` alone matches after a dot, so a field NAMED `nodes` read as one. */
  it('does not read a mid-path .nodes. as a node reference', () => {
    const msg = 'nodes.n_a.config.url: ${params.nodes.n_d} is malformed';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg.replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url"),
    );
  });

  /**
   * The id ends at the bracket, so an INDEXED root still names its node.
   *
   * Deliberate even though `refRoot` refuses this path outright (a root is
   * `nodes.<id>.output.<name>` or `nodes.<id>.status`, and `leadingFields` stops
   * at the first index) — so the message here is "refused outright", not "no such
   * producer". Naming the node is still the useful thing to say: the operator
   * typed `n_d`, and which box they meant is exactly what they cannot read back.
   */
  it('glosses an indexed reference, whose id ends at the bracket', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${nodes.n_d[0]} is malformed',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toContain('${nodes.n_d[0]} (“HTTP request 2”)');
  });

  /** One node named twice in one span is named ONCE — the gloss dedups. */
  it('names a node once however many times a single span references it', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${default(nodes.n_d.output.v, nodes.n_d.output.w)} is malformed',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toContain('(“HTTP request 2”)');
    expect(out).not.toContain('(“HTTP request 2”, “HTTP request 2”)');
  });

  /**
   * A CONTAINER id after `nodes.` names nothing. The gloss resolves through
   * `nodeLabels` rather than the container-inclusive `label` used by passes 1-4,
   * because `${nodes.…}` is a node root and never a container — so a container id
   * appearing there is a broken reference, and inventing 'Stage 1' for it would
   * assert a relationship the language does not have.
   */
  it('does not name a CONTAINER that appears after nodes.', () => {
    const msg = 'nodes.n_a.config.url: ${nodes.stage_1.output.v} does not name an upstream node';
    expect(readableIssue(msg, [A, B, C, D], [], containers)).toBe(
      msg.replace('nodes.n_a.config.url', "node 'HTTP request 1' config.url"),
    );
  });

  /**
   * `unterminatedAt` is ignored, which is safe only because this pass APPENDS.
   * A malformed tail costs its own gloss and nothing else — every span before it
   * is still named, and no text is dropped.
   */
  it('glosses what it can and emits an unterminated tail verbatim', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${nodes.n_d.output.v} then ${nodes.n_b.output',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toBe(
      "node 'HTTP request 1' config.url: ${nodes.n_d.output.v} (“HTTP request 2”) " +
        'then ${nodes.n_b.output',
    );
  });

  /**
   * The cost of scanning the body TEXTUALLY rather than parsing it, pinned so it
   * is a known behaviour and not a surprise: an id merely MENTIONED inside a
   * string literal reads as a reference. Harmless for a display gloss, and the
   * alternative is `parseExpr` in a try/catch over exactly the malformed bodies a
   * validator quotes.
   *
   * It takes a full dotted reference inside the literal: the id must end on a
   * character the class excludes, so `"nodes.n_d"` captures `n_d"` and resolves
   * to nothing, while `"nodes.n_d.output.v"` captures `n_d` and does gloss.
   */
  it('glosses a node id mentioned inside a string literal — the textual-scan cost', () => {
    const out = readableIssue(
      'nodes.n_a.config.url: ${default(params.a, "nodes.n_d.output.v")} is malformed',
      [A, B, C, D],
      [],
      containers,
    );
    expect(out).toContain('(“HTTP request 2”)');
  });
});

describe('consequenceMessage', () => {
  it('is null when the edit costs nothing — no dialog for a routine move', () => {
    expect(
      consequenceMessage({ newIssues: [], routingChange: null }, [A, B, C], [], [], 'undo me'),
    ).toBeNull();
  });

  it('states the routing flip in the operator’s terms', () => {
    const msg = consequenceMessage(
      { newIssues: [], routingChange: routingChangeBetween(doc(), doc({ containers: STAGE })) },
      [A, B, C],
      [],
      [],
      'undo me',
    );
    expect(msg).toContain('parallel roots');
    // #1397 — the body only: the question is the caller's, and leads.
    expect(msg).not.toContain('Apply it anyway?');
  });

  /**
   * #840 — the two arms that did not exist. #881: both now NAME what starts, by
   * the label the canvas box carries (`activityLabels`, #878).
   */
  it('states a routing change between two partitioned shapes', () => {
    const before: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b', 'n_c'] }];
    const msg = consequenceMessage(
      {
        newIssues: [],
        routingChange: routingChangeBetween(
          doc({ containers: before }),
          doc({ containers: STAGE }),
        ),
      },
      [A, B, C],
      [],
      STAGE,
      'undo me',
    );
    expect(msg).toContain('changes that inferred routing');
    // Stage 1 now holds n_b, n_c: the roots are n_a and the stage itself.
    expect(msg).toContain('2 things then start in parallel: “HTTP request 1”, “Stage 1”');
  });

  it('states the flip back to a single sequence when the last container goes', () => {
    const msg = consequenceMessage(
      { newIssues: [], routingChange: routingChangeBetween(doc({ containers: STAGE }), doc()) },
      [A, B, C],
      [],
      [],
      'undo me',
    );
    expect(msg).toContain('one sequence');
    expect(msg).toContain('HTTP request 1 → LLM call 1');
    expect(msg).toContain('Saving mints');
  });

  it('truncates an enumerated sequence at IMPLICIT_CHAIN_PREVIEW and counts the rest', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `n_${i}`);
    const msg = routingSentence(
      { from: null, to: { kind: 'chain', order: ids } },
      (id) => `Step ${id.slice(2)}`,
    );
    expect(msg).toContain('Step 0 → Step 1 → Step 2 → Step 3 → Step 4 → Step 5 +3 more');
    expect(msg).not.toContain('Step 6');
  });

  it('truncates enumerated parallel roots too, keeping the true count', () => {
    const roots = Array.from({ length: 8 }, (_, i) => `n_${i}`);
    const msg = routingSentence(
      {
        from: null,
        to: { kind: 'partitioned', partition: { roots, containerRoots: [], follows: [] } },
      },
      (id) => `Step ${id.slice(2)}`,
    );
    expect(msg).toContain('8 things then start in parallel');
    expect(msg).toContain('“Step 5” +2 more');
    expect(msg).not.toContain('Step 6');
  });

  it('says "starts at", not "1 things", for a single root', () => {
    const msg = routingSentence(
      {
        from: null,
        to: {
          kind: 'partitioned',
          partition: { roots: ['n_a'], containerRoots: [], follows: [] },
        },
      },
      () => 'HTTP request 1',
    );
    expect(msg).toContain('It then starts at HTTP request 1.');
  });

  it('humanises every issue it lists and names the way back out', () => {
    const containers: Container[] = [{ id: 'stage_1', kind: 'stage', children: ['n_b'] }];
    const msg = consequenceMessage(
      { newIssues: [`edge 'e_ab': crosses a container boundary`], routingChange: null },
      [A, B, C],
      [AB],
      containers,
      'You can undo it by setting the activity back to — none —.',
    );
    expect(msg).toContain('HTTP request 1 → LLM call 1');
    expect(msg).not.toContain('e_ab');
    expect(msg).toContain('— none —');
  });

  /**
   * The recovery sentence is the CALLER's, because the two edits do not share
   * one. Following "set it back to — none —" after CREATING a loop empties it,
   * which is a worse doc than the one being escaped — so the create path names
   * the container's own delete instead.
   */
  it('states the recovery the CALLER gave it, verbatim', () => {
    const msg = consequenceMessage(
      { newIssues: [`container 'stage_1': broken`], routingChange: null },
      [A],
      [],
      [{ id: 'stage_1', kind: 'stage', children: [] }],
      'You can undo it with the ✕ on the container box.',
    );
    expect(msg).toContain('✕ on the container box');
    expect(msg).not.toContain('— none —');
  });

  it('states BOTH consequences when an edit has both', () => {
    const msg = consequenceMessage(
      {
        newIssues: [`container 'stage_1': child 'n_x' is not a node in this pipeline`],
        routingChange: routingChangeBetween(doc(), doc({ containers: STAGE })),
      },
      [A, B, C],
      [],
      [{ id: 'stage_1', kind: 'stage', children: [] }],
      'undo me',
    );
    expect(msg).toContain('parallel roots');
    expect(msg).toContain('unsavable');
  });
});

describe('issueSubject (#863)', () => {
  it.each([
    ['node.n_a.condition: an if needs a boolean condition expression', 'node', 'n_a'],
    ['node.n_a: an execute_pipeline needs a call config', 'node', 'n_a'],
    ['nodes.n_a.config.url: ${nodes.n_b.output.x} does not name an upstream node', 'node', 'n_a'],
    ['container.loop_1.exitWhen: exitWhen must be a boolean expression', 'container', 'loop_1'],
    ["node 'n_a': policy.secureInput needs policy.secureOutput here", 'node', 'n_a'],
    ["duplicate node id 'n_a' (ids must be globally unique)", 'node', 'n_a'],
    ["container 'loop_1': a loop needs an exitWhen", 'container', 'loop_1'],
    ["container id 'loop_1' collides with an existing node id", 'container', 'loop_1'],
    ["edge 'e_ab': to 'n_x' is not a node or container in this pipeline", 'edge', 'e_ab'],
    ["back-edge 'e_ab': must declare maxBounces", 'edge', 'e_ab'],
  ])('reads the leading location of %s', (issue, kind, id) => {
    expect(issueSubject(issue)).toEqual({ kind, id });
  });

  it.each([
    // An id AFTER the location names some other element — never the subject.
    "param 'p': expected a finite number",
    'forward cycle detected involving {n_a, n_b} — the forward graph must be a DAG',
    "call_pipeline depth exceeds 3 at version 'pv_1'",
    "x: ${nodes.n_a.output.v} — node 'n_a' has secure outputs",
  ])('finds no single subject in %s', (issue) => {
    expect(issueSubject(issue)).toBeUndefined();
  });
});

describe('issuesBySubject (#863)', () => {
  /** The canvas's own pairing: the real validators, each message with its display text. */
  function attributed(d: ContainerEditDoc) {
    const located = [
      ...validateCanvas(d.nodes, d.edges, d.containers, d.params, d.variables, []),
      ...policyIssues(d.nodes),
    ].map((raw) => ({ raw, text: readableIssue(raw, d.nodes, d.edges, d.containers) }));
    return { located, map: issuesBySubject(located, d.nodes, d.edges, d.containers) };
  }

  it('puts a bad reference on the node whose config holds it, in its readable form', () => {
    const bad: Node = { ...A, config: { url: '${nodes.ghost.output.body}' } };
    const { located, map } = attributed(doc({ nodes: [bad, B] }));
    expect(located.length).toBeGreaterThan(0);
    const own = map.get(subjectKey('node', 'n_a'));
    expect(own?.map((i) => i.raw)).toEqual(located.map((i) => i.raw));
    expect(own?.[0]?.text).toMatch(/^node 'HTTP request 1' config\.url:/);
    expect(map.has(subjectKey('node', 'n_b'))).toBe(false);
  });

  it('never badges the PRODUCER a consumer names mid-sentence', () => {
    // `n_b` reads an output `n_a` does not declare: the message names `n_a`
    // twice (in the expression and quoted), and `n_b` only in its location.
    const producer: Node = {
      ...A,
      config: { ...A.config, outputs: [{ name: 'real', type: 'string' }] },
    };
    const consumer: Node = { ...B, config: { prompt: '${nodes.n_a.output.missing}' } };
    const { located, map } = attributed(doc({ nodes: [producer, consumer], edges: [AB] }));
    expect(located.some((i) => i.raw.includes("'n_a'") || i.raw.includes('nodes.n_a'))).toBe(true);
    expect(map.has(subjectKey('node', 'n_a'))).toBe(false);
    expect(map.get(subjectKey('node', 'n_b'))?.length).toBeGreaterThan(0);
  });

  it('attributes container and edge issues to the container and the edge', () => {
    const loop: Container = { id: 'loop_1', kind: 'loop', children: ['n_b'] };
    const dangling: Edge = { id: 'e_x', from: 'n_a', to: 'n_ghost', on: 'success' };
    const { map } = attributed(doc({ nodes: [A, B], edges: [dangling], containers: [loop] }));
    expect(map.get(subjectKey('container', 'loop_1'))?.[0]?.text).toMatch(
      /^container 'Until 1': a loop needs an exitWhen/,
    );
    expect(map.get(subjectKey('edge', 'e_x'))?.[0]?.raw).toMatch(/^edge 'e_x': to 'n_ghost'/);
  });

  it('leaves an issue with no single subject out of the map — it stays in the full list', () => {
    const cycle: Edge[] = [AB, { id: 'e_ba', from: 'n_b', to: 'n_a', on: 'success' }];
    const { located, map } = attributed(doc({ nodes: [A, B], edges: cycle }));
    expect(located.some((i) => i.raw.startsWith('forward cycle detected'))).toBe(true);
    expect([...map.values()].flat().some((i) => i.raw.startsWith('forward cycle'))).toBe(false);
  });

  it('drops a subject id that names nothing of that kind in the doc', () => {
    const map = issuesBySubject(
      [
        { raw: "edge 'n_a': not real", text: 'x' },
        { raw: "container 'n_a': not real", text: 'y' },
      ],
      [A],
      [],
      [],
    );
    expect(map.size).toBe(0);
  });

  it("attributes a node's policy refusal to that node", () => {
    const retrying: Node = { ...A, policy: { retryIntervalSeconds: 5 } };
    const { map } = attributed(doc({ nodes: [retrying] }));
    expect(
      map.get(subjectKey('node', 'n_a'))?.some((i) => i.raw.startsWith("node 'n_a': policy")),
    ).toBe(true);
  });

  it('reads a dotted id to its real end, not to the first dot', () => {
    // ids are `z.string().min(1)`: an imported doc can hold both `a` and `a.b`.
    const a: Node = { ...A, id: 'a' };
    const ab: Node = { ...B, id: 'a.b' };
    const map = issuesBySubject(
      [
        { raw: 'nodes.a.b.config.url: bad', text: 'x' },
        { raw: 'node.a: an execute_pipeline needs a call config', text: 'y' },
      ],
      [a, ab],
      [],
      [],
    );
    expect(map.get(subjectKey('node', 'a.b'))?.map((i) => i.text)).toEqual(['x']);
    expect(map.get(subjectKey('node', 'a'))?.map((i) => i.text)).toEqual(['y']);
  });
});

describe('sameAttribution (#863)', () => {
  const one = (raw: string, text = raw) => ({ raw, text });
  const map = (entries: Array<[string, Array<{ raw: string; text: string }>]>) => new Map(entries);

  it('is true for equal content held in different objects', () => {
    expect(sameAttribution(map([['node:a', [one('x')]]]), map([['node:a', [one('x')]]]))).toBe(
      true,
    );
    expect(sameAttribution(map([]), map([]))).toBe(true);
  });

  it.each([
    ['a different subject', map([['node:b', [one('x')]]])],
    [
      'an extra subject',
      map([
        ['node:a', [one('x')]],
        ['node:b', [one('y')]],
      ]),
    ],
    ['an extra message', map([['node:a', [one('x'), one('y')]]])],
    ['a different raw message', map([['node:a', [one('z', 'x')]]])],
    // A rename changes only the READABLE text — the badge's title must follow it.
    ['the same raw message worded differently', map([['node:a', [one('x', 'renamed')]]])],
  ])('is false for %s', (_, other) => {
    expect(sameAttribution(map([['node:a', [one('x')]]]), other)).toBe(false);
  });
});

/**
 * #1397 — the builders the canvas hands to `useConfirm`. The dialog takes its
 * title from the FIRST paragraph, so the question must lead and the
 * consequences must not: a body-first message would title the dialog with a
 * paragraph of bullets.
 */
describe('containerEditQuestion / newContainerQuestion (#1397)', () => {
  it.each([
    ['Stage', 'a Stage'],
    ['ForEach', 'a ForEach'],
    ['Until', 'an Until'],
  ])('names %s with its article', (title, expected) => {
    expect(withArticle(title)).toBe(expected);
  });

  it('is null for an edit with nothing to confirm', () => {
    expect(containerEditQuestion(doc(), [], 'undo me', 'Move it?')).toBeNull();
  });

  it("leads with the caller's question, then the consequences", () => {
    const msg = containerEditQuestion(doc(), STAGE, 'undo me', 'Move B into Stage 1?')!;
    const [title, ...body] = msg.split('\n\n');
    expect(title).toBe('Move B into Stage 1?');
    expect(body.join('\n\n')).toContain('parallel roots');
  });

  it('asks about a new container only when it changes routing', () => {
    // An edge-less chain: the first container partitions it.
    const msg = newContainerQuestion(doc(), 'foreach', 'ForEach')!;
    expect(msg.split('\n\n')[0]).toBe('Add a ForEach container?');
    expect(msg).toContain('parallel roots');
    expect(newContainerQuestion(doc(), 'loop', 'Until')!.split('\n\n')[0]).toBe(
      'Add an Until container?',
    );
    // No activities, so no routing for a box to change.
    expect(newContainerQuestion(doc({ nodes: [] }), 'foreach', 'ForEach')).toBeNull();
  });
});
