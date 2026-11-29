import { describe, expect, it } from 'vitest';
import type {
  Container,
  Edge,
  EdgeOn,
  Node,
  OperationalEdge,
  Param,
  PipelineVersion,
} from '../types.js';
import {
  CONTAINER_CONFIG_FIELDS,
  CONTAINER_CONFIG_FIELD_NAMES,
  CONTAINER_GENERAL_FIELD_NAMES,
  validateDoc,
  validateRefs,
  type ContainerConfigField,
  type PipelineResolver,
} from '../params.js';
import { validatePipelineDoc } from '../validate-pipeline.js';
import { ContainerSchema, type ContainerKind } from '../../schemas/pipeline.js';
import { lowerAgentTaskStructuredOutputs } from '../../catalog/lower.js';

// --- helpers ---------------------------------------------------------------

let seq = 0;
function node(id: string, config: Record<string, unknown> = {}, extra: Partial<Node> = {}): Node {
  seq += 1;
  return {
    id,
    type: 'agent_task',
    config: { task: 't', ...config },
    position: { x: seq, y: 0 },
    ...extra,
  };
}
function callNode(id: string, pipelineVersionId: string): Node {
  return node(id, {}, { type: 'call_pipeline', call: { pipelineVersionId, params: {} } });
}
function edge(
  from: string,
  to: string,
  on: EdgeOn,
  extra: Partial<Omit<OperationalEdge, 'on'>> = {},
): Edge {
  return { id: `${from}->${to}:${on}`, from, to, on, ...extra };
}
function doc(
  nodes: Node[],
  edges: Edge[] = [],
  containers: Container[] = [],
  params: Param[] = [],
): Pick<PipelineVersion, 'params' | 'nodes' | 'edges' | 'containers' | 'variables'> {
  return { params, nodes, edges, containers, variables: [] };
}

// ===========================================================================
// config.outputs — a corrupt contract is REPORTED, not silently ignored (F13a)
// ===========================================================================

describe('validateDoc — config.outputs (F13a)', () => {
  it('reports a malformed config.outputs', () => {
    const d = doc([node('a', { outputs: [{ name: 'text', type: 'strng' }] })]);
    expect(validateDoc(d).join(' ')).toContain("node 'a': config.outputs is malformed");
  });

  it('reports duplicate output names', () => {
    const d = doc([
      node('a', {
        outputs: [
          { name: 'text', type: 'string' },
          { name: 'text', type: 'number' },
        ],
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('duplicate output name');
  });

  it('reports a malformed contract ONCE per node, not once per ref against it', () => {
    const d = doc(
      [
        node('a', { outputs: [{ name: 'text', type: 'strng' }] }),
        node('b', { x: '${nodes.a.output.text}', y: '${nodes.a.output.other}' }),
      ],
      [edge('a', 'b', 'success')],
    );
    const malformed = validateDoc(d).filter((e) => e.includes('config.outputs is malformed'));
    expect(malformed).toHaveLength(1);
  });

  it('says nothing about a node with no declared outputs', () => {
    expect(validateDoc(doc([node('a')])).join(' ')).not.toContain('config.outputs');
  });

  it('says nothing about a valid contract', () => {
    const d = doc([node('a', { outputs: [{ name: 'text', type: 'string' }] })]);
    expect(validateDoc(d).join(' ')).not.toContain('config.outputs');
  });
});

// ===========================================================================
// llm_call structured outputSchema — save-time subset validation (#2 L4a)
// ===========================================================================

describe('validateDoc — llm_call structured outputSchema (L4a)', () => {
  function llm(id: string, config: Record<string, unknown>): Node {
    return node(id, config, { type: 'llm_call' });
  }
  const okSchema = { type: 'object', properties: { category: { type: 'string' } } };

  it('accepts a valid structured llm_call', () => {
    const d = doc([llm('a', { prompt: 'x', outputMode: 'structured', outputSchema: okSchema })]);
    expect(validateDoc(d).join(' ')).not.toContain('outputSchema');
  });

  it('accepts a plain text (or legacy) llm_call with no output surface', () => {
    expect(validateDoc(doc([llm('a', { prompt: 'x' })])).join(' ')).not.toContain('outputSchema');
    expect(
      validateDoc(doc([llm('a', { prompt: 'x', outputMode: 'text' })])).join(' '),
    ).not.toContain('outputSchema');
  });

  it('reports structured mode without an outputSchema', () => {
    const d = doc([llm('a', { prompt: 'x', outputMode: 'structured' })]);
    expect(validateDoc(d).join(' ')).toContain('node.a: outputSchema');
    expect(validateDoc(d).join(' ')).toContain('requires an outputSchema');
  });

  it('reports an outputSchema without structured mode (text-mode stray schema)', () => {
    const d = doc([llm('a', { prompt: 'x', outputSchema: okSchema })]);
    expect(validateDoc(d).join(' ')).toContain('only valid with');
  });

  it('reports an empty-properties structured schema', () => {
    const d = doc([
      llm('a', {
        prompt: 'x',
        outputMode: 'structured',
        outputSchema: { type: 'object', properties: {} },
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('at least one property');
  });

  it('reports a non-addressable property name', () => {
    const d = doc([
      llm('a', {
        prompt: 'x',
        outputMode: 'structured',
        outputSchema: { type: 'object', properties: { 'my-field': { type: 'string' } } },
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('not addressable');
  });

  it('reports oneOf/anyOf and an unsupported property type (strict subset)', () => {
    const oneOf = doc([
      llm('a', {
        prompt: 'x',
        outputMode: 'structured',
        outputSchema: { type: 'object', properties: { x: { type: 'string' } }, oneOf: [] },
      }),
    ]);
    expect(validateDoc(oneOf).join(' ')).toContain('outputSchema');
    const badType = doc([
      llm('a', {
        prompt: 'x',
        outputMode: 'structured',
        outputSchema: { type: 'object', properties: { x: { type: 'null' } } },
      }),
    ]);
    expect(validateDoc(badType).join(' ')).toContain('outputSchema');
  });

  it('reports a `required` naming an undeclared property', () => {
    const d = doc([
      llm('a', {
        prompt: 'x',
        outputMode: 'structured',
        outputSchema: {
          type: 'object',
          properties: { x: { type: 'string' } },
          required: ['ghost'],
        },
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('undeclared property');
  });
});

// ===========================================================================
// agent_task structured outputSchema — save-time subset validation (#2 L11b)
// ===========================================================================

describe('validateDoc — agent_task structured outputSchema (L11b)', () => {
  // The default `node()` helper is already an agent_task.
  const okSchema = { type: 'object', properties: { verdict: { type: 'string' } } };

  it('accepts a valid structured agent_task (presence of outputSchema = opt-in)', () => {
    const d = doc([node('a', { task: 't', outputSchema: okSchema })]);
    expect(validateDoc(d).join(' ')).not.toContain('outputSchema');
  });

  it('accepts a plain agent_task with no outputSchema (no coupling to enforce)', () => {
    expect(validateDoc(doc([node('a', { task: 't' })])).join(' ')).not.toContain('outputSchema');
  });

  it('reports an empty-properties structured schema, prefixed node.<id>: outputSchema', () => {
    const d = doc([node('a', { task: 't', outputSchema: { type: 'object', properties: {} } })]);
    expect(validateDoc(d).join(' ')).toContain('node.a: outputSchema');
    expect(validateDoc(d).join(' ')).toContain('at least one property');
  });

  it('reports a non-addressable property name', () => {
    const d = doc([
      node('a', {
        task: 't',
        outputSchema: { type: 'object', properties: { 'my-field': { type: 'string' } } },
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('not addressable');
  });

  it('reports an unsupported property type (strict subset)', () => {
    const d = doc([
      node('a', {
        task: 't',
        outputSchema: { type: 'object', properties: { x: { type: 'null' } } },
      }),
    ]);
    expect(validateDoc(d).join(' ')).toContain('outputSchema');
  });

  it('lowering and validation gate on the SAME predicate: a schema lowers IFF it saves', () => {
    // Both `lowerAgentTaskStructuredOutputs` and `validateAgentTaskOutput` gate on
    // `llmOutputSchemaSchema.safeParse(config.outputSchema)`. This pins the SSOT
    // invariant: whatever the validator lets save is exactly what lowering derives —
    // no garbage-lowered contract, no un-saveable-but-lowered node.
    const cases: Array<{ outputSchema?: unknown }> = [
      { outputSchema: okSchema }, // valid
      { outputSchema: { type: 'object', properties: {} } }, // invalid (empty)
      { outputSchema: { type: 'object', properties: { 'bad-name': { type: 'string' } } } }, // invalid
      {}, // absent
    ];
    for (const extra of cases) {
      const config = { task: 't', ...extra };
      const [lowered] = lowerAgentTaskStructuredOutputs([node('a', config)]);
      const derived = lowered!.config['outputs'] !== undefined;
      const saves = !validateDoc(doc([node('a', config)])).some((e) => e.includes('outputSchema'));
      expect(derived).toBe(saves && extra.outputSchema !== undefined);
    }
  });
});

// ===========================================================================
// Container children — existence + disjointness + loop/stage config
// ===========================================================================

describe('validateDoc — containers', () => {
  it('accepts a well-formed stage + loop doc (no errors)', () => {
    const d = doc(
      [node('a'), node('w'), node('check', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [edge('w', 'check', 'success')],
      [
        { id: 'stg', kind: 'stage', children: ['a'] },
        {
          id: 'lp',
          kind: 'loop',
          children: ['w', 'check'],
          exitWhen: '${nodes.check.output.done}',
          maxRounds: 5,
        },
      ],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects a child id that is not a node', () => {
    const d = doc([node('a')], [], [{ id: 'stg', kind: 'stage', children: ['a', 'ghost'] }]);
    expect(validateDoc(d).join(' ')).toContain("child 'ghost' is not a node");
  });

  it('rejects a child shared by two containers (must be disjoint)', () => {
    const d = doc(
      [node('a'), node('b')],
      [],
      [
        { id: 'c1', kind: 'stage', children: ['a', 'b'] },
        { id: 'c2', kind: 'stage', children: ['b'] },
      ],
    );
    expect(validateDoc(d).join(' ')).toContain('must be disjoint');
  });

  it('rejects a loop with no exitWhen', () => {
    const d = doc([node('w')], [], [{ id: 'lp', kind: 'loop', children: ['w'] }]);
    expect(validateDoc(d).join(' ')).toContain('a loop needs an exitWhen');
  });

  it('rejects a maxRounds-only loop (maxRounds is the cap, exitWhen is the exit)', () => {
    const d = doc([node('w')], [], [{ id: 'lp', kind: 'loop', children: ['w'], maxRounds: 3 }]);
    expect(validateDoc(d).join(' ')).toContain('a loop needs an exitWhen');
  });

  it('rejects an exitWhen on a stage (loop-only)', () => {
    const d = doc(
      [node('a')],
      [],
      [{ id: 'stg', kind: 'stage', children: ['a'], exitWhen: '${params.x}' }],
    );
    expect(validateDoc(d).join(' ')).toContain('exitWhen is only meaningful on a loop');
  });

  // #4 A17 — a wall-clock `timeout` is loop-only (a stage/foreach cannot spin).
  it('accepts a timeout on a loop', () => {
    const d = doc(
      [node('w'), node('check', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [edge('w', 'check', 'success')],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w', 'check'],
          exitWhen: '${nodes.check.output.done}',
          timeout: 3600,
        },
      ],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects a timeout on a stage (loop-only)', () => {
    const d = doc([node('a')], [], [{ id: 'stg', kind: 'stage', children: ['a'], timeout: 60 }]);
    expect(validateDoc(d).join(' ')).toContain('timeout is only meaningful on a loop, not a stage');
  });

  it('rejects a timeout on a foreach (loop-only)', () => {
    const d = doc(
      [node('a')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['a'], items: '${params.xs}', timeout: 60 }],
    );
    expect(validateDoc(d).join(' ')).toContain(
      'timeout is only meaningful on a loop, not a foreach',
    );
  });

  // A constant is not an exit condition: `${true}` exits after round one and
  // `${false}` never exits. These were unresolvable-ref errors until literals
  // became parseable at #6 E1, so the rule is now explicit.
  it.each(['${true}', '${false}', '${7.5}', "${'done'}"])(
    'rejects the constant exitWhen %s',
    (exitWhen) => {
      const d = doc([node('w')], [], [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen }]);
      expect(validateDoc(d).join(' ')).toContain('must reference child outputs, not the constant');
    },
  );

  // #6 E2 — `exitWhen` is a whole-value-REQUIRED field: an embedded expression
  // resolves to the STRING "true"/"false", never a boolean, so the loop silently
  // spins to maxRounds instead of exiting. Spec #6's spike proved this shape.
  it('rejects an EMBEDDED exitWhen (it would coerce the boolean to a string)', () => {
    const d = doc(
      [node('w', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [],
      [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen: 'done=${nodes.w.output.done}' }],
    );
    expect(validateDoc(d).join(' ')).toContain('whole-value');
  });

  it('accepts a PADDED lone exitWhen — the canonical trim decides the mode (I1)', () => {
    // A stray space must not demote the boolean. This is Round-2 I1's whole point.
    const d = doc(
      [node('w', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [],
      [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen: ' ${nodes.w.output.done} ' }],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  it('reports an embedded CONSTANT exitWhen as embedded, not as a constant', () => {
    // Pre-E2 the constant rule scanned every match, so `x=${true}` was reported
    // as a constant though the real defect is the embedding. One mode decision,
    // one accurate diagnostic.
    const errors = doc(
      [node('w')],
      [],
      [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen: 'x=${true}' }],
    );
    const joined = validateDoc(errors).join(' ');
    expect(joined).toContain('whole-value');
    expect(joined).not.toContain('not the constant');
  });

  it('reports an unterminated exitWhen EXACTLY once', () => {
    // The mode check and the grammar scan both look at this field; only the
    // grammar scan owns the message. Two identical badges is a real (if small)
    // regression, so pin the count end-to-end where "once" actually means
    // something — `validateWholeValue` alone cannot make this claim.
    const d = doc(
      [node('w')],
      [],
      [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen: '${nodes.w.output.done' }],
    );
    const errors = validateDoc(d).filter((e) => e.includes('unterminated'));
    expect(errors).toHaveLength(1);
  });

  it('rejects a LITERAL exitWhen without claiming it is interpolated', () => {
    // `exitWhen: 'true'` has no braces at all — the embedded-interpolation
    // message would be factually wrong. Distinct modes, distinct diagnostics.
    const d = doc([node('w')], [], [{ id: 'lp', kind: 'loop', children: ['w'], exitWhen: 'true' }]);
    const joined = validateDoc(d).join(' ');
    expect(joined).toContain('exitWhen must be a ${...} expression');
    expect(joined).not.toContain('text around the braces');
  });

  it('rejects an exitWhen referencing a non-child node output', () => {
    const d = doc(
      [node('w'), node('outsider', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w'],
          exitWhen: '${nodes.outsider.output.done}',
          maxRounds: 3,
        },
      ],
    );
    expect(validateDoc(d).join(' ')).toContain('outsider');
  });
});

// ===========================================================================
// foreach container (#4 A4)
// ===========================================================================

describe('validateDoc — foreach container (#4 A4)', () => {
  const LIST: Param = { name: 'list', type: 'json', required: true };

  it('accepts a well-formed foreach (items + a body child, ${item} in the body)', () => {
    const d = doc(
      [node('w', { x: '${item}' })],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}' }],
      [LIST],
    );
    expect(validateDoc(d)).toEqual([]);
    expect(validateRefs(d)).toEqual([]);
  });

  it('rejects a foreach with no items expression', () => {
    const d = doc([node('w')], [], [{ id: 'fe', kind: 'foreach', children: ['w'] }]);
    expect(validateDoc(d).join(' ')).toContain('a foreach needs an items expression');
  });

  it('rejects an exitWhen on a foreach (loop-only)', () => {
    const d = doc(
      [node('w')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}', exitWhen: '${x}' }],
      [LIST],
    );
    expect(validateDoc(d).join(' ')).toContain(
      'exitWhen is only meaningful on a loop, not a foreach',
    );
  });

  it('rejects a maxRounds on a foreach (loop-only)', () => {
    const d = doc(
      [node('w')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}', maxRounds: 3 }],
      [LIST],
    );
    expect(validateDoc(d).join(' ')).toContain(
      'maxRounds is only meaningful on a loop, not a foreach',
    );
  });

  /**
   * #859 — the hole this closed. `maxRounds` had a foreach-only refusal, so a
   * `stage` carrying a round cap validated CLEAN: the U23 config panel (which
   * offers the field on neither) and the validator disagreed by exactly this
   * cell, and `CONTAINER_CONFIG_FIELDS` had to declare it unpinnable.
   *
   * A stage runs its body once, so the field is as dead here as it is on a
   * foreach — and as `timeout` already was on both.
   */
  it('rejects a maxRounds on a stage (loop-only)', () => {
    const d = doc([node('w')], [], [{ id: 'st', kind: 'stage', children: ['w'], maxRounds: 3 }]);
    expect(validateDoc(d)).toContain(
      "container 'st': maxRounds is only meaningful on a loop, not a stage",
    );
  });

  /**
   * The two refusals are ONE `kind !== 'loop'` rule, not a stage rule bolted
   * beside a foreach one — so a doc illegal on both counts is refused once per
   * container and worded identically. This is the pin for that: the foreach
   * MESSAGE is byte-identical to the dedicated rule it replaced (`${c.kind}`
   * renders `foreach`), which is what made the consolidation safe to take.
   *
   * Message, not array position — a foreach carrying `maxRounds` alongside a
   * foreach-specific defect reports the two in the other order now, since the
   * rule moved out of the `kind === 'foreach'` block. Deliberately NOT pinned
   * here: nothing consumes the array positionally, and a test asserting the
   * order would be inventing a contract rather than recording one.
   */
  it('words both kinds through the same rule', () => {
    const stray = (kind: 'stage' | 'foreach') =>
      validateDoc(
        doc(
          [node('w')],
          [],
          [
            {
              id: 'c',
              kind,
              children: ['w'],
              maxRounds: 3,
              ...(kind === 'foreach' ? { items: '${params.list}' } : {}),
            },
          ],
          kind === 'foreach' ? [LIST] : [],
        ),
      ).filter((e) => e.includes('maxRounds'));

    expect(stray('foreach')).toEqual([
      "container 'c': maxRounds is only meaningful on a loop, not a foreach",
    ]);
    expect(stray('stage')).toEqual([
      "container 'c': maxRounds is only meaningful on a loop, not a stage",
    ]);
  });

  it('rejects a stray items on a loop or stage (foreach-only, symmetric with exitWhen)', () => {
    const onLoop = doc(
      [node('w', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w'],
          exitWhen: '${nodes.w.output.done}',
          items: '${params.list}',
        },
      ],
      [LIST],
    );
    expect(validateDoc(onLoop).join(' ')).toContain(
      'items is only meaningful on a foreach, not a loop',
    );
    const onStage = doc(
      [node('a')],
      [],
      [{ id: 'stg', kind: 'stage', children: ['a'], items: '${params.list}' }],
      [LIST],
    );
    expect(validateDoc(onStage).join(' ')).toContain(
      'items is only meaningful on a foreach, not a stage',
    );
  });

  it('rejects a foreach with no children (a useless empty body)', () => {
    const d = doc(
      [],
      [],
      [{ id: 'fe', kind: 'foreach', children: [], items: '${params.list}' }],
      [LIST],
    );
    expect(validateDoc(d).join(' ')).toContain('a foreach needs at least one child');
  });

  it('rejects a non-whole-value (interpolated) items — it can only be a string', () => {
    const d = doc(
      [node('w')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: 'x=${params.list}' }],
      [LIST],
    );
    expect(validateDoc(d).join(' ')).toContain('whole-value');
  });

  // #864 — the TYPE half of `items`, mirroring exitWhen's boolean check. Before
  // it, a scalar-typed reference saved clean and failed every run at
  // `evalForeachItems` ("items must resolve to an array").
  it('rejects items whose expression is a SCALAR type — it can never be an array', () => {
    const NAME: Param = { name: 'name', type: 'string', required: true };
    for (const items of ['${params.name}', '${run.runId}', '${nodes.src.output.n}']) {
      const d = doc(
        [node('src', { outputs: [{ name: 'n', type: 'number' }] }), node('w')],
        [edge('src', 'fe', 'success')],
        [{ id: 'fe', kind: 'foreach', children: ['w'], items }],
        [NAME],
      );
      expect(validateDoc(d).join(' '), items).toContain(
        'container.fe.items: items must be an array expression, got',
      );
    }
  });

  it('accepts items whose type COULD be an array — json, any, an array-returning fn', () => {
    const CSV: Param = { name: 'csv', type: 'string', required: true };
    for (const items of ['${params.list}', '${trigger.body}', "${split(params.csv, ',')}"]) {
      const d = doc(
        [node('w')],
        [],
        [{ id: 'fe', kind: 'foreach', children: ['w'], items }],
        [LIST, CSV],
      );
      expect(validateDoc(d), items).toEqual([]);
    }
  });

  it('rejects a literal items with no ${} at all', () => {
    const d = doc(
      [node('w')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: 'a,b,c' }],
    );
    expect(validateDoc(d).join(' ')).toContain('items must be a ${...} expression');
  });

  it('rejects items that references ${item} (unbound — items runs before any item exists)', () => {
    const d = doc(
      [node('w')],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${item}' }],
    );
    expect(validateDoc(d).join(' ')).toContain('only bound inside a filter/map/count');
  });

  it('rejects items that references its OWN child output (not produced until the body runs)', () => {
    const d = doc(
      [node('w', { outputs: [{ name: 'v', type: 'number' }] })],
      [],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${nodes.w.output.v}' }],
    );
    // `w` is the foreach's own child, excluded from the items outer scope.
    expect(validateDoc(d).join(' ')).toContain('nodes.w.output.v');
  });

  it('accepts items that references an UPSTREAM node output', () => {
    const d = doc(
      [node('src', { outputs: [{ name: 'rows', type: 'json' }] }), node('w')],
      [edge('src', 'fe', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${nodes.src.output.rows}' }],
    );
    expect(validateDoc(d)).toEqual([]);
    expect(validateRefs(d)).toEqual([]);
  });

  it('KEEPS rejecting ${item} in a NON-foreach node config (regression on the itemInScope gate)', () => {
    const d = doc([node('lonely', { x: '${item}' })]);
    expect(validateRefs(d).join(' ')).toContain('only bound inside a filter/map/count');
  });

  it('ACCEPTS a downstream ${nodes.<foreach>.output.results} ref (#567: container is a first-class producer)', () => {
    // Container ids are now first-class producers in `computeGraph`/`outputsById`
    // (#567): a foreach declares the single output `results` (json), and the outer
    // `fe → after` success edge makes `fe` a guaranteed producer at `after`. So the
    // ref that the RUN path already resolves (reduce-p2c: 'exposes results to a
    // downstream …') validates at SAVE too, instead of the old advisory false-reject.
    const d = doc(
      [node('w'), node('after', { got: '${nodes.fe.output.results}' })],
      [edge('fe', 'after', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}' }],
      [LIST],
    );
    expect(validateDoc(d)).toEqual([]);
    expect(validateRefs(d)).toEqual([]);
  });

  it('rejects a downstream ${nodes.<foreach>.output.<undeclared>} by the name-check (#567)', () => {
    // A foreach declares exactly `results`; any other output name is refused at save
    // by the same producer-name check that governs a node's declared outputs.
    const d = doc(
      [node('w'), node('after', { got: '${nodes.fe.output.nope}' })],
      [edge('fe', 'after', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}' }],
      [LIST],
    );
    expect(validateRefs(d).join(' ')).toContain("declares no output named 'nope'");
  });

  it('rejects a foreach items ref to a node that does NOT dominate the container (#567)', () => {
    // Pre-#567 `validateForeachItems` was permissive on dominance (availability =
    // "any non-child node output") because a container's graph position was not
    // modelled. Now `items` is scanned in the container endpoint's real OUTER
    // dominance set, so a ref to a DOWNSTREAM node (`later`, reachable only AFTER
    // `fe` exits) is caught at SAVE instead of at run time (`invalid_event`).
    const d = doc(
      [node('w', { x: '${item}' }), node('later')],
      [edge('fe', 'later', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${nodes.later.output.x}' }],
    );
    expect(validateDoc(d).join(' ')).toContain('does not name an upstream');
  });

  it('disables ${nodes.<foreachChild>.status} refs — the child re-runs per item (G1)', () => {
    // A foreach re-runs its children (one round per item) via resetContainerRound,
    // so a status ref to a re-running child is not stable — refused at save, the
    // same rule a loop/back-edge triggers (`canReRunNodes`).
    const withForeach = doc(
      [node('w'), node('reader', { s: '${nodes.w.status}' })],
      [edge('fe', 'reader', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}' }],
      [LIST],
    );
    expect(validateRefs(withForeach).join(' ')).toContain('nodes.w.status');
  });
});

// ===========================================================================
// container producers in the static ref-checker (#567)
// ===========================================================================

describe('validateDoc — container output refs (#567)', () => {
  it('resolves a downstream ${nodes.<stage>.output.<k>} (loop/stage project child outputs; name unchecked, dominance checked)', () => {
    // A `stage`/`loop` has no fixed declared contract (it projects its last round's
    // merged child outputs), so the NAME check is skipped — but the container id is a
    // first-class producer, so the `stg → after` success edge makes it guaranteed at
    // `after`. Any output key resolves.
    const d = doc(
      [
        node('w', { outputs: [{ name: 'k', type: 'string' }] }),
        node('after', { got: '${nodes.stg.output.k}' }),
      ],
      [edge('stg', 'after', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['w'] }],
    );
    expect(validateDoc(d)).toEqual([]);
    expect(validateRefs(d)).toEqual([]);
  });

  it('still rejects a ${nodes.<container>.output.<k>} on a node the container does NOT dominate', () => {
    // No edge from `stg` to `reader`: the container does not dominate `reader`, so its
    // output is not available there — a false-accept would be the never-safe direction.
    const d = doc(
      [node('w'), node('reader', { got: '${nodes.stg.output.k}' }), node('sink')],
      [edge('reader', 'sink', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['w'] }],
    );
    expect(validateRefs(d).join(' ')).toContain('does not name an upstream');
  });

  it('preserves conservative any-join: a sibling output behind a container under join:any is NOT guaranteed', () => {
    // `after` has join:any over {stg, sib}: it dispatches the moment EITHER settles,
    // so a still-running `sib` is not guaranteed. With `stg` now tracked, the
    // guaranteed-intersection over both incoming branches correctly excludes `sib`
    // (the old `untrackedAnyJoin` zeroing is unneeded for a real container).
    const d = doc(
      [
        node('w'),
        node('sib', { outputs: [{ name: 'v', type: 'string' }] }),
        node('after', { join: 'any', got: '${nodes.sib.output.v}' }),
      ],
      [edge('stg', 'after', 'success'), edge('sib', 'after', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['w'] }],
    );
    expect(validateRefs(d).join(' ')).toContain('not guaranteed here');
  });

  it('a child→container back-edge grants NO default()-only soft visibility (soft stays node-only)', () => {
    // #567 widens forward reachability/dominance to container endpoints but keeps the
    // back-edge/soft analysis NODE-ONLY. A loop child bouncing to its enclosing
    // container must not manufacture a new `default()`-visible source for an outside
    // reader (soft is the one LOOSENING direction — a false-accept surface). Even
    // wrapped in default(), an outside ref to a loop child is refused (a downstream
    // reader consumes the loop via `${nodes.lp.output.*}`, never a child directly).
    const d = doc(
      [
        node('w', { outputs: [{ name: 'done', type: 'boolean' }] }),
        node('reader', { got: '${default(nodes.w.output.done, false)}' }),
      ],
      [edge('lp', 'reader', 'success'), edge('w', 'lp', 'failure', { back: true, maxBounces: 2 })],
      [{ id: 'lp', kind: 'loop', children: ['w'], maxRounds: 3 }],
    );
    // The specific message pins the mechanism: `w` is not soft-visible to `reader`,
    // so it lands in the "no upstream" branch, not "wrap it in default()".
    expect(validateRefs(d).join(' ')).toContain('does not name an upstream');
  });

  it('rejects a downstream ${nodes.<foreach>.output.results} on a node the foreach does NOT dominate', () => {
    // The dominance check is container-kind-agnostic: a foreach's declared `results`
    // still requires the foreach to dominate the reader (no `fe → reader` edge here).
    const d = doc(
      [node('w'), node('reader', { got: '${nodes.fe.output.results}' }), node('sink')],
      [edge('reader', 'sink', 'success')],
      [{ id: 'fe', kind: 'foreach', children: ['w'], items: '${params.list}' }],
      [{ name: 'list', type: 'json', required: true }],
    );
    expect(validateRefs(d).join(' ')).toContain('does not name an upstream');
  });
});

// ===========================================================================
// Back-edge ancestry
// ===========================================================================

describe('validateDoc — back-edge ancestry', () => {
  it('accepts a back-edge whose target is an ancestor of its source', () => {
    // gen -> check (forward); check -> gen (back) — gen IS an ancestor of check.
    const d = doc(
      [node('gen'), node('check')],
      [
        edge('gen', 'check', 'success'),
        edge('check', 'gen', 'failure', { back: true, maxBounces: 3 }),
      ],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects a back-edge whose target is NOT an ancestor of its source', () => {
    // gen -> check forward; a back-edge gen -> check is NOT valid (check is a
    // DESCENDANT of gen, not an ancestor).
    const d = doc(
      [node('gen'), node('check')],
      [edge('gen', 'check', 'success'), edge('gen', 'check', 'failure', { back: true })],
    );
    expect(validateDoc(d).join(' ')).toContain('must be an ancestor');
  });

  it('accepts a back-edge whose target is the enclosing loop CONTAINER (containment ancestry)', () => {
    // check is a child of lp → lp encloses (is an ancestor of) check, so a
    // back-edge check -> lp is valid.
    const d = doc(
      [node('w'), node('check', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [
        edge('w', 'check', 'success'),
        edge('check', 'lp', 'failure', { back: true, maxBounces: 2 }),
      ],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w', 'check'],
          exitWhen: '${nodes.check.output.done}',
          maxRounds: 5,
        },
      ],
    );
    expect(validateDoc(d).some((e) => e.includes('must be an ancestor'))).toBe(false);
  });
});

// ===========================================================================
// call_pipeline cycle + depth
// ===========================================================================

describe('validateDoc — call graph', () => {
  it('rejects a direct self-call (a node calling its own version)', () => {
    const d = doc([callNode('caller', 'pv_self')]);
    expect(validateDoc(d, { selfId: 'pv_self' }).join(' ')).toContain('calls its own version');
  });

  // #6 E2 — a `$${`-escaped call target is a LITERAL id, not a dynamic `${}` one.
  // The old `includes('${')` test read the escape as dynamic and silently dropped
  // the node from the cycle/depth analysis, exempting it from both checks.
  it('a $${-escaped call target is literal — it does NOT escape cycle detection', () => {
    const d = doc([callNode('caller', '$${pv_self}')]);
    // The id the run would actually call is `${pv_self}` (substitute unescapes it
    // and resolves no refs), so that is the id the call graph must analyse.
    expect(validateDoc(d, { selfId: '${pv_self}' }).join(' ')).toContain('calls its own version');
  });

  it('a genuinely dynamic ${} call target is still skipped (unresolvable at save)', () => {
    const d = doc([callNode('caller', '${params.target}')]);
    expect(validateDoc(d, { selfId: 'pv_self' })).toEqual([]);
  });

  it('rejects a call CYCLE across pipelines (A → B → A)', () => {
    const resolve: PipelineResolver = (id) => {
      if (id === 'pv_b') return { nodes: [callNode('back', 'pv_a')] };
      return undefined;
    };
    const d = doc([callNode('c', 'pv_b')]); // pv_a calls pv_b, pv_b calls pv_a
    const errs = validateDoc(d, { selfId: 'pv_a', resolvePipeline: resolve });
    expect(errs.join(' ')).toContain('cycle');
  });

  it('rejects a call chain deeper than maxCallDepth', () => {
    // pv_a → pv_b → pv_c → pv_d → pv_e : 4 hops, exceeds a maxCallDepth of 3.
    const chain: Record<string, string | null> = {
      pv_b: 'pv_c',
      pv_c: 'pv_d',
      pv_d: 'pv_e',
      pv_e: null,
    };
    const resolve: PipelineResolver = (id) => {
      const next = chain[id];
      if (next === undefined) return undefined;
      return { nodes: next === null ? [] : [callNode('n', next)] };
    };
    const d = doc([callNode('c', 'pv_b')]);
    const errs = validateDoc(d, { selfId: 'pv_a', resolvePipeline: resolve, maxCallDepth: 3 });
    expect(errs.join(' ')).toContain('depth exceeds 3');
  });

  it('accepts a call chain within maxCallDepth', () => {
    const chain: Record<string, string | null> = { pv_b: 'pv_c', pv_c: null };
    const resolve: PipelineResolver = (id) => {
      const next = chain[id];
      if (next === undefined) return undefined;
      return { nodes: next === null ? [] : [callNode('n', next)] };
    };
    const d = doc([callNode('c', 'pv_b')]);
    expect(validateDoc(d, { selfId: 'pv_a', resolvePipeline: resolve, maxCallDepth: 3 })).toEqual(
      [],
    );
  });

  it('skips a dynamic ${} call target (not statically resolvable — no false cycle)', () => {
    const d = doc([callNode('c', '${params.child}')]);
    expect(validateDoc(d, { selfId: 'pv_a' })).toEqual([]);
  });

  // validatePipelineDoc is the ONE composition both gates call. The server gate
  // passes an owner-scoped resolver (#495); the canvas passes none. Pin that the
  // options FORWARD, so the call graph runs only when a resolver is supplied —
  // preserving canvas parity (a doc that badges clean is not newly refused).
  it('validatePipelineDoc forwards options to validateDoc (call graph runs only with a resolver)', () => {
    const d = doc([callNode('caller', 'pv_self')]);
    expect(validatePipelineDoc(d)).toEqual([]); // no selfId → call graph does not run
    expect(validatePipelineDoc(d, { selfId: 'pv_self' }).join(' ')).toContain(
      'calls its own version',
    );
  });
});

describe('validateDoc — execute_pipeline requires a call config (#4 A9)', () => {
  it('rejects an execute_pipeline node with NO call config (a call-less call node)', () => {
    // An `execute_pipeline` routes structurally on `node.call`. Without it, the
    // reducer falls through to dispatch and the executor fails it
    // CONTROL_NOT_DISPATCHABLE at run time — refuse it at SAVE instead.
    const d = doc([node('ep', {}, { type: 'execute_pipeline' })]);
    expect(validateDoc(d).join(' ')).toContain('node.ep: an execute_pipeline needs a call config');
  });

  it('accepts an execute_pipeline node that carries a call config', () => {
    const d = doc([
      node('ep', {}, { type: 'execute_pipeline', call: { pipelineVersionId: 'pv_1', params: {} } }),
    ]);
    expect(validateDoc(d)).toEqual([]);
  });

  it('does NOT require a call on a legacy call_pipeline-typed node (rule is type-specific, back-compat)', () => {
    // The rule keys on `type === 'execute_pipeline'`, so a legacy `call_pipeline`
    // node (any other type) is untouched — its call is optional as before.
    // #1480 — with no `call` it is an ordinary node of an unknown type, which
    // the executor would refuse, so the save gate refuses it as that (and only
    // that: the A9 rule still does not fire).
    const d = doc([node('c', {}, { type: 'call_pipeline' })]);
    expect(validateDoc(d)).toEqual([
      expect.stringMatching(/^node 'c': type: unknown activity type 'call_pipeline'/),
    ]);
  });
});

// ===========================================================================
// P2c fix wave — termination + id safety (back-edge bounds, cycles, id space)
// ===========================================================================

describe('validateDoc — back-edge termination guards', () => {
  it('rejects a back-edge with no maxBounces (an unbounded loop never terminates)', () => {
    // gen -> check forward; check -> gen back, but NO maxBounces.
    const d = doc(
      [node('gen'), node('check')],
      [edge('gen', 'check', 'success'), edge('check', 'gen', 'failure', { back: true })],
    );
    expect(validateDoc(d).join(' ')).toContain('must declare maxBounces');
  });

  it('accepts a bounded back-edge whose reset body re-runs its source', () => {
    const d = doc(
      [node('gen'), node('check')],
      [
        edge('gen', 'check', 'success'),
        edge('check', 'gen', 'failure', { back: true, maxBounces: 3 }),
      ],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects a container-targeted back-edge whose source is OUTSIDE the container (no progress)', () => {
    // lp -> post forward (so lp reaches post → ancestry passes); post -> lp back.
    // The reset body is lp's children {w, check}, which does NOT include `post`,
    // so firing resets nothing that un-satisfies the edge — it would re-fire forever.
    const d = doc(
      [node('w'), node('check', { outputs: [{ name: 'done', type: 'boolean' }] }), node('post')],
      [
        edge('w', 'check', 'success'),
        edge('lp', 'post', 'success'),
        edge('post', 'lp', 'failure', { back: true, maxBounces: 2 }),
      ],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w', 'check'],
          exitWhen: '${nodes.check.output.done}',
          maxRounds: 5,
        },
      ],
    );
    expect(validateDoc(d).join(' ')).toContain('makes no progress');
  });
});

describe('validateDoc — forward graph must be a DAG', () => {
  it('rejects a forward cycle (a -> b -> a, both forward edges)', () => {
    const d = doc([node('a'), node('b')], [edge('a', 'b', 'success'), edge('b', 'a', 'success')]);
    expect(validateDoc(d).join(' ')).toContain('forward cycle detected');
  });

  it('a genuine loop expressed as a back-edge is NOT flagged as a forward cycle', () => {
    const d = doc(
      [node('a'), node('b')],
      [edge('a', 'b', 'success'), edge('b', 'a', 'failure', { back: true, maxBounces: 3 })],
    );
    expect(validateDoc(d).some((e) => e.includes('forward cycle'))).toBe(false);
  });
});

describe('validateDoc — global id uniqueness', () => {
  it('rejects a container id that collides with a node id', () => {
    const d = doc([node('x')], [], [{ id: 'x', kind: 'stage', children: ['x'] }]);
    expect(validateDoc(d).join(' ')).toContain('collides with an existing node id');
  });

  it('rejects two containers sharing an id', () => {
    const d = doc(
      [node('a'), node('b')],
      [],
      [
        { id: 'dup', kind: 'stage', children: ['a'] },
        { id: 'dup', kind: 'stage', children: ['b'] },
      ],
    );
    expect(validateDoc(d).join(' ')).toContain('collides with an existing container id');
  });

  it('rejects a duplicate node id', () => {
    const d = doc([node('a'), node('a')]);
    expect(validateDoc(d).join(' ')).toContain("duplicate node id 'a'");
  });
});

// ===========================================================================
// Edge ENDPOINT EXISTENCE (#786). An edge whose `from`/`to` names nothing in
// the doc used to validate CLEAN and mint into an immutable — therefore
// unrepairable — version. This is the backstop UNDER the canvas cascades:
// before this rule they were the only thing between an operator and a corrupt
// version. REFUSED, never pruned: mirrors the dangling container-CHILD rule
// (`child 'Y' is not a node in this pipeline`), and silently dropping an edge
// out of a submitted doc is the fail-open direction.
// ===========================================================================

describe('validateDoc — edge endpoints must exist (#786)', () => {
  it("refuses an edge whose 'from' names nothing", () => {
    const d = doc([node('after')], [edge('ghost', 'after', 'success')]);
    expect(validateDoc(d).join(' ')).toContain(
      "edge 'ghost->after:success': from 'ghost' is not a node or container in this pipeline",
    );
  });

  it("refuses an edge whose 'to' names nothing", () => {
    const d = doc([node('a')], [edge('a', 'ghost', 'success')]);
    expect(validateDoc(d).join(' ')).toContain(
      "edge 'a->ghost:success': to 'ghost' is not a node or container in this pipeline",
    );
  });

  it('reports BOTH endpoints of a wholly dangling edge', () => {
    const d = doc([node('a')], [edge('ghost_a', 'ghost_b', 'success')]);
    const errs = validateDoc(d);
    expect(errs.some((e) => e.includes("from 'ghost_a'"))).toBe(true);
    expect(errs.some((e) => e.includes("to 'ghost_b'"))).toBe(true);
  });

  it('refuses every operational outcome, not just success', () => {
    for (const on of ['failure', 'completion', 'skipped'] as const) {
      const d = doc([node('a')], [edge('a', 'ghost', on)]);
      expect(validateDoc(d).join(' ')).toContain("to 'ghost' is not a node or container");
    }
  });

  // Suppression is decided PER EDGE by a predicate, so a shared id cannot
  // cross-suppress. Nothing validates edge-id uniqueness, so the obvious
  // refactor — collect the dangling edges into a `Set` keyed on `e.id` — would
  // silently let one dangling edge take a well-formed namesake's diagnostics
  // with it. This test is what fails if anyone reintroduces that shape.
  it('does not let a dangling edge suppress a NAMESAKE edge that is well formed', () => {
    const d = doc(
      [node('a'), node('outside')],
      [
        // Both carry id 'e1'. The first dangles; the second is a real
        // container-boundary violation (a child may only leave via its container).
        edge('ghost', 'a', 'success', { id: 'e1' }),
        edge('a', 'outside', 'success', { id: 'e1' }),
      ],
      [{ id: 'stg', kind: 'stage', children: ['a'] }],
    );
    const errs = validateDoc(d).join(' ');
    expect(errs).toContain("from 'ghost' is not a node or container");
    expect(errs).toContain('crosses a container boundary');
  });

  // A dangling `to` must not suppress a rule that reads only `from` — the branch
  // edge below has TWO independent faults and the author should see both rather
  // than pay a save round-trip per error.
  it('reports a non-branching SOURCE alongside a dangling target', () => {
    const d = doc([node('a')], [{ id: 'e1', from: 'a', to: 'ghost', on: 'branch', branch: 'x' }]);
    const errs = validateDoc(d).join(' ');
    expect(errs).toContain("to 'ghost' is not a node or container");
    expect(errs).toContain("source 'a' is not a branching activity");
  });

  // `maxBounces` needs no id to resolve, so it is reported even when the
  // back-edge's endpoint is absent; ancestry and no-progress are not, because
  // both would be wrong answers about an id that is not there.
  it('still demands maxBounces on a dangling back-edge, but not ancestry/progress', () => {
    const d = doc([node('a')], [edge('a', 'ghost_loop', 'success', { back: true })]);
    const errs = validateDoc(d).join(' ');
    expect(errs).toContain("to 'ghost_loop' is not a node or container");
    expect(errs).toContain('must declare maxBounces');
    expect(errs).not.toContain('must be an ancestor');
    expect(errs).not.toContain('makes no progress');
  });

  // The container-boundary rule reads BOTH endpoints, and its predicate is
  // `owner.get(from) !== owner.get(to)` — so an absent id's very ABSENCE from the
  // ownership map made it report a crossing into a container that does not exist.
  it('does not report a container-boundary crossing into an id that does not exist', () => {
    const d = doc(
      [node('a'), node('b')],
      [edge('a', 'ghost', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['a'] }],
    );
    const errs = validateDoc(d).join(' ');
    expect(errs).toContain("to 'ghost' is not a node or container");
    expect(errs).not.toContain('crosses a container boundary');
  });

  // A CONTAINER id is a legal edge endpoint — `from`/`to` is one string field
  // over the shared node/container namespace. The over-rejection guard: this
  // rule must resolve against nodes UNION containers, never nodes alone.
  it('accepts a container as an edge endpoint', () => {
    const d = doc(
      [node('a'), node('b')],
      [edge('stage_1', 'b', 'success')],
      [{ id: 'stage_1', kind: 'stage', children: ['a'] }],
    );
    expect(validateDoc(d).join(' ')).not.toContain('is not a node or container');
  });

  // The TRUE diagnosis REPLACES the misleading derived one. A dangling branch
  // source used to be reported as "not a branching activity" — a wrong answer
  // about a node that does not exist.
  it('replaces the not-a-branching-activity misdiagnosis on a dangling branch source', () => {
    const d = doc(
      [node('b')],
      [{ id: 'e1', from: 'ghost_if', to: 'b', on: 'branch', branch: 'true' }],
    );
    const errs = validateDoc(d);
    expect(errs.join(' ')).toContain("from 'ghost_if' is not a node or container");
    expect(errs.join(' ')).not.toContain('is not a branching activity');
  });

  // Same for a back-edge, which otherwise emits up to THREE misdiagnoses
  // (ancestry, no-progress, maxBounces) about an id that is simply absent.
  it('replaces the ancestry/no-progress misdiagnoses on a dangling back-edge', () => {
    const d = doc([node('a')], [edge('a', 'ghost_loop', 'success', { back: true, maxBounces: 2 })]);
    const errs = validateDoc(d);
    expect(errs.join(' ')).toContain("to 'ghost_loop' is not a node or container");
    expect(errs.join(' ')).not.toContain('must be an ancestor');
    expect(errs.join(' ')).not.toContain('makes no progress');
  });

  it('still validates a well-formed doc clean', () => {
    const d = doc([node('a'), node('b')], [edge('a', 'b', 'success')]);
    expect(validatePipelineDoc(d)).toEqual([]);
  });
});

describe('validateDoc — container boundary encapsulation', () => {
  it('rejects a forward edge from a child to an OUTSIDE top-level node', () => {
    // `a` is a child of stg; a -> b crosses the container boundary.
    const d = doc(
      [node('a'), node('b')],
      [edge('a', 'b', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['a'] }],
    );
    expect(validateDoc(d).join(' ')).toContain('crosses a container boundary');
  });

  it('accepts a child→child edge and the container→outside outer edge', () => {
    const d = doc(
      [node('a'), node('b'), node('after')],
      [edge('a', 'b', 'success'), edge('stg', 'after', 'success')],
      [{ id: 'stg', kind: 'stage', children: ['a', 'b'] }],
    );
    expect(validateDoc(d)).toEqual([]);
  });
});

// ===========================================================================
// Business `branch` edges — the declared-branch rule (#4 A0 makes them routable)
// ===========================================================================

describe('validateDoc — branch edges route against the declared-branch rule (#4 A0)', () => {
  // Since #4 A0 a branch edge is valid iff its SOURCE is a branching activity
  // that DECLARES the label. `if` declares exactly {'true','false'}; any other
  // source declares none. Parse stays permissive (a git import round-trips one);
  // this rule is advisory (canvas badge + the #444 write gate). The reducer's
  // run-time routing (`edge-model`/`branch-routing.test.ts`) is the other half.
  const ifNode = (id: string, condition = "${equals(nodes.c.output.ok, 'true')}"): Node =>
    node(id, { condition }, { type: 'if' });

  it('accepts an if node with true/false branch edges', () => {
    const d = doc(
      [ifNode('if_1'), node('a'), node('b')],
      [
        { id: 'e1', from: 'if_1', to: 'a', on: 'branch', branch: 'true' },
        { id: 'e2', from: 'if_1', to: 'b', on: 'branch', branch: 'false' },
      ],
    );
    // No branch-edge or condition error (there may be a ref error for `nodes.c`,
    // which does not exist — so assert on the branch/condition rules only).
    const errors = validateDoc(d).join(' ');
    expect(errors).not.toMatch(/does not declare branch/);
    expect(errors).not.toMatch(/is not a branching activity/);
  });

  it('rejects a branch edge whose source is NOT a branching activity', () => {
    const d = doc(
      [node('plain'), node('t')],
      [{ id: 'e1', from: 'plain', to: 't', on: 'branch', branch: 'true' }],
    );
    const errors = validateDoc(d).join(' ');
    expect(errors).toContain("edge 'e1'");
    expect(errors).toMatch(/not a branching activity/);
  });

  it('rejects a branch label an if does not declare', () => {
    const d = doc(
      [ifNode('if_1'), node('t')],
      [{ id: 'e1', from: 'if_1', to: 't', on: 'branch', branch: 'maybe' }],
    );
    const errors = validateDoc(d).join(' ');
    expect(errors).toContain("edge 'e1'");
    expect(errors).toMatch(/does not declare branch 'maybe'/);
  });

  it('#1482 an if condition written with an infix operator names the function to use', () => {
    const errors = validatePipelineDoc(doc([ifNode('if_1', '${1 > 0}')]));
    const about = errors.filter((e) => e.includes('if_1'));
    expect(about.length).toBeGreaterThan(0);
    expect(about.some((e) => e.includes('use greater(a, b)'))).toBe(true);
  });

  it('rejects an if whose condition is missing or an embedded (non-whole-value) expression', () => {
    const missing = validateDoc(doc([node('if_1', {}, { type: 'if' })])).join(' ');
    expect(missing).toMatch(/node\.if_1\.condition: an if needs a boolean condition/);

    const embedded = validateDoc(doc([ifNode('if_2', 'ok=${nodes.c.output.ok}')])).join(' ');
    expect(embedded).toMatch(/node\.if_2\.condition:/);
  });

  it('still accepts the four operational conditions', () => {
    const d = doc(
      [node('a'), node('b')],
      [
        edge('a', 'b', 'success'),
        edge('a', 'b', 'failure'),
        edge('a', 'b', 'completion'),
        edge('a', 'b', 'skipped'),
      ],
    );
    expect(validateDoc(d)).toEqual([]);
  });

  // #4 A2 — a `switch` declares its configured `cases` labels PLUS `default`.
  const switchNode = (id: string, on: unknown, cases: unknown): Node =>
    node(id, { on, cases }, { type: 'switch' });

  it('accepts a switch with case + default branch edges (incl. an embedded on)', () => {
    const d = doc(
      [
        switchNode('sw', 'tier-${nodes.c.output.n}', ['tier-1', 'tier-2']),
        node('a'),
        node('b'),
        node('z'),
      ],
      [
        { id: 'e1', from: 'sw', to: 'a', on: 'branch', branch: 'tier-1' },
        { id: 'e2', from: 'sw', to: 'b', on: 'branch', branch: 'tier-2' },
        { id: 'e3', from: 'sw', to: 'z', on: 'branch', branch: 'default' },
      ],
    );
    const errors = validateDoc(d).join(' ');
    expect(errors).not.toMatch(/does not declare branch/);
    expect(errors).not.toMatch(/is not a branching activity/);
    expect(errors).not.toMatch(/node\.sw\./);
  });

  it('rejects a switch branch edge for an undeclared case', () => {
    const d = doc(
      [switchNode('sw', '${nodes.c.output.tier}', ['gold']), node('t')],
      [{ id: 'e1', from: 'sw', to: 't', on: 'branch', branch: 'silver' }],
    );
    const errors = validateDoc(d).join(' ');
    expect(errors).toContain("edge 'e1'");
    expect(errors).toMatch(/does not declare branch 'silver'/);
  });

  it('rejects a switch missing on, an empty cases, and a case named default', () => {
    const noOn = validateDoc(doc([node('sw', { cases: ['x'] }, { type: 'switch' })])).join(' ');
    expect(noOn).toMatch(/node\.sw\.on: a switch needs a string 'on'/);

    const noCases = validateDoc(doc([switchNode('sw', '${nodes.c.output.t}', [])])).join(' ');
    expect(noCases).toMatch(/node\.sw\.cases: a switch needs a non-empty/);

    const dupAndDefault = validateDoc(
      doc([switchNode('sw', '${nodes.c.output.t}', ['a', 'a', 'default'])]),
    ).join(' ');
    expect(dupAndDefault).toMatch(/node\.sw\.cases\[1\]: duplicate case label 'a'/);
    expect(dupAndDefault).toMatch(/node\.sw\.cases\[2\]: a case may not be named 'default'/);
  });

  // #4 A7 — a `fail` needs a non-empty `message` (the save-time half of the rule
  // the reducer's `evalFailMessage` enforces at run time).
  const failNode = (id: string, message: unknown): Node => node(id, { message }, { type: 'fail' });

  it('accepts a fail with a non-empty message (embedded ${} allowed)', () => {
    const ok = validateDoc(doc([failNode('f', 'rejected tier ${nodes.c.output.tier}')]));
    expect(ok).toEqual([]);
  });

  it('rejects a fail whose message is missing, empty, or non-string', () => {
    const missing = validateDoc(doc([node('f', {}, { type: 'fail' })])).join(' ');
    expect(missing).toMatch(/node\.f\.message: a fail needs a non-empty message/);

    const empty = validateDoc(doc([failNode('f', '   ')])).join(' ');
    expect(empty).toMatch(/node\.f\.message: a fail needs a non-empty message/);

    const nonString = validateDoc(doc([failNode('f', 42)])).join(' ');
    expect(nonString).toMatch(/node\.f\.message: a fail needs a non-empty message/);
  });

  it('rejects a branch edge off a fail — a fail declares no branches', () => {
    // A `fail` produces a FAILURE, not a branch: its downstream is a `failure`
    // operational edge, so a `branch` edge off it is invalid.
    const d = doc(
      [failNode('f', 'boom'), node('t')],
      [{ id: 'e1', from: 'f', to: 't', on: 'branch', branch: 'whatever' }],
    );
    const errors = validateDoc(d).join(' ');
    expect(errors).toContain("edge 'e1'");
    expect(errors).toMatch(/is not a branching activity/);
  });
});

// ===========================================================================
// connectionParams — shape rules at SAVE time (#2 L13b)
// ===========================================================================

describe('validateDoc — connectionParams shape (L13b)', () => {
  it('accepts connectionParams alongside a connectionId (literal or ${})', () => {
    const literal = node('n', {}, { connectionId: 'conn_1', connectionParams: { model: 'x' } });
    expect(validateDoc(doc([literal]))).toEqual([]);
    const dynamic = node(
      'd',
      {},
      { connectionId: '${params.provider}', connectionParams: { model: '${params.model}' } },
    );
    const params: Param[] = [
      { name: 'provider', type: 'string', required: true },
      { name: 'model', type: 'string', required: true },
    ];
    expect(validateDoc(doc([dynamic], [], [], params))).toEqual([]);
  });

  it('rejects connectionParams without a connectionId (silently-inert config)', () => {
    const d = doc([node('n', {}, { connectionParams: { model: 'x' } })]);
    const errors = validateDoc(d).join(' ');
    expect(errors).toMatch(/node\.n: connectionParams .*connectionId/);
  });

  it('rejects connectionParams on a call node (child pipeline owns dispatch)', () => {
    const withConn = {
      ...callNode('c', 'ver_1'),
      connectionId: 'conn_1',
      connectionParams: { model: 'x' },
    };
    const errors = validateDoc(doc([withConn])).join(' ');
    expect(errors).toMatch(/node\.c: connectionParams .*call node/);
  });

  it('rejects an EMPTY connectionParams record without a connectionId too', () => {
    // {} binds nothing but still signals intent — same inert-config refusal.
    const d = doc([node('n', {}, { connectionParams: {} })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: connectionParams/);
  });
});

// ===========================================================================
// datasetParams — per-end dataset overrides' shape rules at SAVE time (#1144)
// ===========================================================================

describe('validateDoc — datasetParams shape (#1144)', () => {
  it('accepts a binding for each end the node addresses (literal or ${})', () => {
    const paired = node(
      'n',
      {},
      {
        datasetIds: { source: 'ds_src', sink: 'ds_sink' },
        datasetParams: { source: { path: 'in.csv' }, sink: { path: '${params.out}' } },
      },
    );
    const params: Param[] = [{ name: 'out', type: 'string', required: true }];
    expect(validateDoc(doc([paired], [], [], params))).toEqual([]);
    const sourceOnly = node(
      's',
      {},
      { datasetIds: { source: 'ds_src' }, datasetParams: { source: { path: 'a.csv' } } },
    );
    expect(validateDoc(doc([sourceOnly]))).toEqual([]);
  });

  it('rejects datasetParams on a node with no datasetIds (silently-inert config)', () => {
    const d = doc([node('n', {}, { datasetParams: { source: { path: 'a.csv' } } })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: datasetParams need datasetIds/);
  });

  it('rejects a SINK binding on a source-only node — that end addresses nothing', () => {
    const d = doc([
      node(
        'n',
        {},
        { datasetIds: { source: 'ds_src' }, datasetParams: { sink: { path: 'b.csv' } } },
      ),
    ]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: datasetParams\.sink needs a sink dataset/);
  });

  it('rejects datasetParams on a call node (child pipeline owns dispatch)', () => {
    const withParams = { ...callNode('c', 'ver_1'), datasetParams: { source: { path: 'a' } } };
    expect(validateDoc(doc([withParams])).join(' ')).toMatch(/node\.c: datasetParams .*call node/);
  });
});

// ===========================================================================
// connectionIds — the paired binding's shape rules at SAVE time (M1, #1104)
// ===========================================================================

describe('validateDoc — connectionIds shape (M1)', () => {
  const pair = { source: 'conn_src', sink: 'conn_sink' };

  it('accepts a pair on its own', () => {
    expect(validateDoc(doc([node('n', {}, { connectionIds: pair })]))).toEqual([]);
  });

  it('rejects a pair ALONGSIDE a singular connectionId (which one binds is undecidable)', () => {
    const d = doc([node('n', {}, { connectionId: 'conn_1', connectionIds: pair })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: connectionId and connectionIds/);
  });

  it('rejects a pair on a call node (child pipeline owns dispatch)', () => {
    const withPair = { ...callNode('c', 'ver_1'), connectionIds: pair };
    expect(validateDoc(doc([withPair])).join(' ')).toMatch(/node\.c: connectionIds .*call node/);
  });

  it('rejects connectionParams alongside a pair (which END they bind is not modelled)', () => {
    const d = doc([node('n', {}, { connectionIds: pair, connectionParams: { model: 'x' } })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: connectionParams/);
  });

  it('still rejects connectionParams when NEITHER binding is present', () => {
    const d = doc([node('n', {}, { connectionParams: { model: 'x' } })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: connectionParams/);
  });
});

// ===========================================================================
// datasetIds — the paired dataset ADDRESS's shape rules at SAVE time (M3, #1117)
// ===========================================================================

describe('validateDoc — datasetIds shape (M3)', () => {
  const datasets = { source: 'ds_src', sink: 'ds_sink' };
  const conns = { source: 'conn_src', sink: 'conn_sink' };

  it('accepts a dataset pair on its own', () => {
    expect(validateDoc(doc([node('n', {}, { datasetIds: datasets })]))).toEqual([]);
  });

  // The combination M5's `copy` is made of. `toEqual([])` rather than a
  // not-to-match: a doc broken for some OTHER reason must fail this too, or the
  // assertion certifies nothing.
  it('accepts a dataset pair ALONGSIDE a connection pair — stores and addresses', () => {
    const d = doc([node('n', {}, { connectionIds: conns, datasetIds: datasets })]);
    expect(validateDoc(d)).toEqual([]);
  });

  // The combination M12's source-only `lookup` will be made of: one store, one
  // address. Refusing it would make that activity unauthorable.
  it('accepts a dataset pair ALONGSIDE a singular connectionId', () => {
    const d = doc([node('n', {}, { connectionId: 'conn_1', datasetIds: datasets })]);
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects a dataset pair on a call node (child pipeline owns dispatch)', () => {
    const withPair = { ...callNode('c', 'ver_1'), datasetIds: datasets };
    expect(validateDoc(doc([withPair])).join(' ')).toMatch(/node\.c: datasetIds .*call node/);
  });
});

// ===========================================================================
// parallel foreach — batchCount (#566 slice 2 / #4 A4b)
// ===========================================================================

describe('validateDoc — parallel foreach batchCount (#4 A4b)', () => {
  const LIST: Param = { name: 'list', type: 'json', required: true };
  const fe = (extra: Partial<Container> = {}): Container => ({
    id: 'fe',
    kind: 'foreach',
    children: ['w'],
    items: '${params.list}',
    ...extra,
  });

  it('accepts batchCount on a foreach (parallel mode)', () => {
    const d = doc([node('w', { x: '${item}' })], [], [fe({ batchCount: 2 })], [LIST]);
    expect(validateDoc(d)).toEqual([]);
  });

  it('accepts an explicit batchCount: 1 (sequential mode, stated)', () => {
    const d = doc([node('w')], [], [fe({ batchCount: 1 })], [LIST]);
    expect(validateDoc(d)).toEqual([]);
  });

  it('rejects batchCount on a loop or stage (foreach-only, symmetric with items)', () => {
    const onLoop = doc(
      [node('w', { outputs: [{ name: 'done', type: 'boolean' }] })],
      [],
      [
        {
          id: 'lp',
          kind: 'loop',
          children: ['w'],
          exitWhen: '${nodes.w.output.done}',
          batchCount: 2,
        },
      ],
    );
    expect(validateDoc(onLoop).join(' ')).toContain(
      'batchCount is only meaningful on a foreach, not a loop',
    );
    const onStage = doc(
      [node('a')],
      [],
      [{ id: 'stg', kind: 'stage', children: ['a'], batchCount: 2 }],
    );
    expect(validateDoc(onStage).join(' ')).toContain(
      'batchCount is only meaningful on a foreach, not a stage',
    );
  });

  it('schema refuses a batchCount over the cap (50) and under 1', () => {
    expect(ContainerSchema.safeParse(fe({ batchCount: 51 })).success).toBe(false);
    expect(ContainerSchema.safeParse(fe({ batchCount: 0 })).success).toBe(false);
    expect(ContainerSchema.safeParse(fe({ batchCount: 2.5 })).success).toBe(false);
    expect(ContainerSchema.safeParse(fe({ batchCount: 50 })).success).toBe(true);
  });

  it('rejects batchCount >= 2 when a back-edge touches the foreach body (bare-id machinery)', () => {
    // w -> w back-edge (self-loop within the body): back-edge bounce counters and
    // reset bodies are keyed by BARE doc ids, so under per-item instances the
    // machinery would be silently dead — refused at save.
    const d = doc(
      [node('w')],
      [edge('w', 'w', 'failure', { back: true, maxBounces: 2 })],
      [fe({ batchCount: 2 })],
      [LIST],
    );
    expect(validateDoc(d).join(' ')).toContain('cannot combine batchCount');
  });

  it('rejects batchCount >= 2 when any doc id contains "@" (instance-key collision)', () => {
    const d = doc([node('w'), node('other@2')], [], [fe({ batchCount: 2 })], [LIST]);
    expect(validateDoc(d).join(' ')).toContain("'@'");
  });

  it('does NOT apply the parallel-only refusals at batchCount 1 / absent', () => {
    const withAt = doc([node('w'), node('other@2')], [], [fe({ batchCount: 1 })], [LIST]);
    expect(validateDoc(withAt).join(' ')).not.toContain("'@'");
  });
});

// --- CONTAINER_CONFIG_FIELDS ↔ validateDoc consistency ---------------------
//
// U23 (#839) gives the canvas a container-config panel. The panel has to know
// which fields a container of a given kind may carry — a decision that ALREADY
// exists, as the refusal block inside `validateDoc`. Restating it in the web
// package would be a SECOND COPY of one decision, so the map is exported from
// here and this test pins the two together.
//
// The predicate is the refusal GRAMMAR, not a hand-picked valid value per
// field: every kind-legality refusal reads `<field> is only meaningful on a
// <kind>`. That keeps the test from drifting into "tune the values until it
// goes green", and it means a doc that is invalid for unrelated reasons cannot
// mask the answer — every other error is filtered out.
describe('CONTAINER_CONFIG_FIELDS', () => {
  const KINDS: ContainerKind[] = ['loop', 'stage', 'foreach'];

  /** A plausible value per field. Its CONTENT is irrelevant to this test. */
  const SAMPLE: Record<ContainerConfigField, unknown> = {
    exitWhen: '${nodes.a.status}',
    maxRounds: 3,
    timeout: 30,
    items: '${run.params.rows}',
    batchCount: 2,
    allowNondeterministicVars: true,
    join: 'all',
  };

  /**
   * Kind-legality refusals `validateDoc` does NOT make, so the map cannot be
   * pinned for them. Each is a validator hole, not a map error — recorded here
   * so it cannot silently grow.
   *
   * EMPTY since #859, which closed the last one (`stage.maxRounds`). Kept rather
   * than deleted because it is the mechanism, not the finding: the third test
   * below asserts the list is EXHAUSTIVE, so a future hole has a declared home
   * and cannot be papered over by quietly widening the second test's skip.
   */
  const UNPINNED: ReadonlyArray<`${ContainerKind}.${ContainerConfigField}`> = [];

  function kindLegalityErrors(kind: ContainerKind, field: ContainerConfigField): string[] {
    const errors = validateDoc({
      params: [],
      variables: [],
      nodes: [node('a')],
      edges: [],
      containers: [{ id: 'c1', kind, children: ['a'], [field]: SAMPLE[field] } as Container],
    });
    return errors.filter((e) => e.includes(`${field} is only meaningful on`));
  }

  it('offers no field the validator would refuse for that kind', () => {
    for (const kind of KINDS) {
      for (const field of CONTAINER_CONFIG_FIELDS[kind]) {
        expect(kindLegalityErrors(kind, field), `${kind}.${field}`).toEqual([]);
      }
    }
  });

  it('omits every field the validator refuses for that kind', () => {
    for (const kind of KINDS) {
      for (const field of CONTAINER_CONFIG_FIELD_NAMES) {
        if (CONTAINER_CONFIG_FIELDS[kind].includes(field)) continue;
        if (UNPINNED.includes(`${kind}.${field}`)) continue;
        expect(kindLegalityErrors(kind, field), `${kind}.${field}`).toHaveLength(1);
      }
    }
  });

  // The exception list is a liability, so it is pinned too: if a validator hole
  // is ever closed, this goes red and the entry must be deleted rather than
  // left to rot into a lie about what the validator does.
  it('still has exactly the validator holes it declares', () => {
    for (const entry of UNPINNED) {
      const [kind, field] = entry.split('.') as [ContainerKind, ContainerConfigField];
      expect(CONTAINER_CONFIG_FIELDS[kind]).not.toContain(field);
      expect(kindLegalityErrors(kind, field), entry).toEqual([]);
    }
  });

  // Every field on `ContainerSchema` is either structural (owned by other
  // canvas affordances), General (#1600 C0e: the General tab) or configurable
  // HERE. A field added to the schema with no home in any of those lists is one
  // the panel would silently never surface.
  it('accounts for every field on ContainerSchema', () => {
    const STRUCTURAL = ['id', 'kind', 'children'];
    const onSchema = Object.keys(ContainerSchema.shape);
    expect([...onSchema].sort()).toEqual(
      [...STRUCTURAL, ...CONTAINER_GENERAL_FIELD_NAMES, ...CONTAINER_CONFIG_FIELD_NAMES].sort(),
    );
  });
});

describe('#796 item 2 — a detached call (wait: false) returns nothing', () => {
  const detached = (id: string, config: Record<string, unknown> = {}): Node =>
    node(id, config, {
      type: 'call_pipeline',
      call: { pipelineVersionId: 'pv_child', params: {}, wait: false },
    });
  const docOf = (nodes: Node[], edges: Edge[] = []) => ({
    params: [],
    variables: [],
    nodes,
    edges,
    containers: [],
  });

  it('refuses declared outputs on a detached call, and not on a waiting one', () => {
    const outputs = [{ name: 'x', type: 'string' }];
    expect(validatePipelineDoc(docOf([detached('c', { outputs })])).join(' ')).toContain(
      'node.c: a call that does not wait for its child returns no outputs',
    );
    const waiting = node(
      'c',
      { outputs },
      {
        type: 'call_pipeline',
        call: { pipelineVersionId: 'pv_child', params: {} },
      },
    );
    expect(validatePipelineDoc(docOf([waiting])).join(' ')).not.toContain('does not wait');
    // An empty declaration declares nothing, so it is not refused.
    expect(validatePipelineDoc(docOf([detached('c', { outputs: [] })]))).toEqual([]);
  });

  it("refuses a ${} naming a detached call's output; the same ref on a waiting call passes", () => {
    const reader = node('r', { prompt: '${nodes.c.output.x}' });
    const e = [edge('c', 'r', 'success')];
    expect(validatePipelineDoc(docOf([detached('c'), reader], e)).join(' ')).toContain(
      "node 'c' declares no output named 'x'",
    );
    expect(validatePipelineDoc(docOf([callNode('c', 'pv_child'), reader], e))).toEqual([]);
  });

  it("a detached call's STATUS stays referable", () => {
    const reader = node('r', { prompt: '${nodes.c.status}' });
    expect(
      validatePipelineDoc(docOf([detached('c'), reader], [edge('c', 'r', 'completion')])),
    ).toEqual([]);
  });
});

// ===========================================================================
// inlineDatasets — an inline Table or Query source's save rules (#1600 C1q)
// ===========================================================================

describe('validateDoc — inlineDatasets (#1600 OR41 C1q)', () => {
  const query = (config: Record<string, unknown>): Partial<Node> => ({
    inlineDatasets: { source: { kind: 'query', config } },
  });

  it('accepts an inline query whose parameter VALUES are ${} expressions, beside a sink dataset', () => {
    const n = node(
      'n',
      {},
      {
        ...query({
          sql: 'SELECT * FROM orders WHERE modified_at > :wm',
          parameters: { wm: '${params.wm}' },
        }),
        datasetIds: { sink: 'ds_sink' },
      },
    );
    const params: Param[] = [{ name: 'wm', type: 'string', required: true }];
    const d = doc([n], [], [], params);
    expect(validateDoc(d)).toEqual([]);
    expect(validateRefs(d)).toEqual([]);
  });

  it('accepts an inline table, and refuses an identifier that is an expression', () => {
    const ok = node(
      't',
      {},
      { inlineDatasets: { source: { kind: 'table', config: { table: 'orders' } } } },
    );
    expect(validateDoc(doc([ok]))).toEqual([]);
    const bad = node(
      'b',
      {},
      {
        inlineDatasets: { source: { kind: 'table', config: { table: '${params.t}' } } },
      },
    );
    expect(validateDoc(doc([bad])).join(' ')).toMatch(
      /node\.b: the inline table source is not valid/,
    );
  });

  // #1478 — a file in a folder as the source, kept with the pipeline.
  it('accepts an inline delimited file, checked like a saved one, with a literal path', () => {
    const file = (config: Record<string, unknown>): Partial<Node> => ({
      type: 'copy',
      inlineDatasets: { source: { kind: 'delimited', config } },
      datasetIds: { sink: 'ds_sink' },
    });
    expect(
      validateDoc(
        doc([
          node(
            'f',
            { mapping: [{ source: 'id', sink: 'id', type: 'string' }] },
            file({ path: '/data/in/orders.csv', header: true }),
          ),
        ]),
      ),
    ).toEqual([]);
    // `header` has no default on a delimited dataset, so it is required inline too.
    expect(
      validateDoc(doc([node('h', {}, file({ path: '/data/in/orders.csv' }))])).join(' '),
    ).toMatch(/node\.h: the inline delimited source is not valid/);
    expect(
      validateDoc(doc([node('k', {}, file({ path: 'a.csv', header: true, delimter: ';' }))])).join(
        ' ',
      ),
    ).toMatch(/node\.k: the inline delimited source is not valid/);
    // Never evaluated, so a `${` would be read as the file name: refused.
    expect(
      validateDoc(
        doc([node('p', {}, file({ path: '/data/${params.day}.csv', header: true }))]),
      ).join(' '),
    ).toMatch(/node\.p: an inline file's path stays literal/);
    // Only Copy reads an inline file: Get metadata addresses a file by its path.
    expect(
      validateDoc(
        doc([
          node(
            'g',
            {},
            {
              type: 'get_metadata',
              inlineDatasets: {
                source: { kind: 'delimited', config: { path: 'a.csv', header: true } },
              },
            },
          ),
        ]),
      ).join(' '),
    ).toMatch(/node\.g: an inline delimited source is not valid for activity 'get_metadata'/);
  });

  // #1600 OR41 C2b — Inline rows: the rows themselves, with ⓕ.
  it('accepts Inline rows on a Copy, literal or dynamic, and refuses rows that are not rows', () => {
    const rows = (id: string, content: string, type = 'copy'): Node =>
      node(
        id,
        { mapping: [{ source: 'id', sink: 'id', type: 'integer' }] },
        {
          type,
          inlineDatasets: { source: { kind: 'inline', config: { content } } },
          datasetIds: { sink: 'ds_sink' },
        },
      );
    expect(validateDoc(doc([rows('a', '[{"id": 1}, {"id": 2}]')]))).toEqual([]);
    expect(validateDoc(doc([rows('e', '[]')]))).toEqual([]);
    const params: Param[] = [{ name: 'rows', type: 'json', required: true }];
    const dynamic = doc([rows('d', '${params.rows}')], [], [], params);
    expect(validateDoc(dynamic)).toEqual([]);
    expect(validateRefs(dynamic)).toEqual([]);
    // A reference to nothing is refused, as in any ⓕ field.
    expect(validateRefs(doc([rows('u', '${params.nope}')])).join(' ')).toMatch(/nope/);
    expect(validateDoc(doc([rows('j', '[{"id": 1}')])).join(' ')).toMatch(
      /node\.j: the inline rows are not valid: the rows are not valid JSON/,
    );
    expect(validateDoc(doc([rows('o', '{"id": 1}')])).join(' ')).toMatch(
      /node\.o: the inline rows are not valid: the rows must be a JSON array of objects/,
    );
    // A rows Copy's alone: a Lookup reads a store.
    expect(validateDoc(doc([rows('l', '[]', 'lookup')])).join(' ')).toMatch(
      /node\.l: an inline inline source is not valid for activity 'lookup'/,
    );
  });

  it("refuses '${' in the SQL text — the statement stays literal", () => {
    const d = doc([node('n', {}, query({ sql: "SELECT * FROM t WHERE a = '${params.a}'" }))]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: an inline query's SQL stays literal/);
  });

  it('refuses an unknown config key rather than stripping it', () => {
    const d = doc([node('n', {}, query({ sql: 'SELECT 1', paramters: { a: 1 } }))]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: the inline query source is not valid/);
  });

  it('refuses a source dataset AND an inline source — two sources', () => {
    const d = doc([
      node('n', {}, { ...query({ sql: 'SELECT 1' }), datasetIds: { source: 'ds_src' } }),
    ]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: a source dataset and an inline source/);
  });

  it('refuses a sink-only datasetIds with no inline source — it names no data to read', () => {
    const d = doc([node('n', {}, { datasetIds: { sink: 'ds_sink' } })]);
    expect(validateDoc(d).join(' ')).toMatch(/node\.n: datasetIds names no source dataset/);
  });

  it('refuses datasetParams.source beside an inline source — its values go in its own parameters', () => {
    const d = doc([
      node(
        'n',
        {},
        {
          ...query({ sql: 'SELECT 1' }),
          datasetIds: { sink: 'ds_sink' },
          datasetParams: { source: { parameters: { a: 1 } } },
        },
      ),
    ]);
    expect(validateDoc(d).join(' ')).toMatch(
      /node\.n: datasetParams\.source needs a source dataset/,
    );
  });

  it('refuses an inline source on a call node', () => {
    const c = { ...callNode('c', 'ver_1'), ...query({ sql: 'SELECT 1' }) };
    expect(validateDoc(doc([c])).join(' ')).toMatch(
      /node\.c: inlineDatasets have no effect on a call node/,
    );
  });

  it('scans parameter refs (an unknown node is refused) and refuses an authored secret anywhere', () => {
    const unknownRef = doc([
      node(
        'n',
        {},
        query({ sql: 'SELECT 1 WHERE :a', parameters: { a: '${nodes.ghost.output.x}' } }),
      ),
    ]);
    expect(validateRefs(unknownRef).join(' ')).toMatch(
      /inlineDatasets\.source\.config\.parameters/,
    );
    const secret = doc([
      node('n', {}, query({ sql: 'SELECT 1', parameters: { a: { $secret: 'conn_1' } } })),
    ]);
    expect(validateRefs(secret).join(' ')).toMatch(/inlineDatasets\.source\.config/);
  });
});
