import { describe, expect, it } from 'vitest';
import {
  lineOf,
  lowerCodeSource,
  parsePipelineCode,
  pipelineCodeText,
  scanJson,
  type PipelineCodeSource,
} from '../pipeline-code.js';
import {
  COPY_FILES_ACTIVITY_TYPE,
  FILE_COPY_ACTIVITY_TYPE,
  IF_ACTIVITY_TYPE,
  WAIT_ACTIVITY_TYPE,
} from '../../catalog/types.js';

/** A small draft with every part of the document in use. */
function draft(): PipelineCodeSource {
  return {
    description: 'Checks the mode, then waits.',
    annotations: ['demo'],
    params: [{ name: 'mode', type: 'string', required: false, default: 'fast' }],
    variables: [{ name: 'count', type: 'number', default: 0 }],
    outputs: [],
    nodes: [
      {
        id: 'check',
        type: IF_ACTIVITY_TYPE,
        config: { expression: "${equals(pipeline.params.mode, 'fast')}" },
        position: { x: 40, y: 80 },
      },
      {
        id: 'wait',
        type: WAIT_ACTIVITY_TYPE,
        config: { seconds: 1, token: { $secret: 'api-token' } },
        connectionId: 'conn-1',
        position: { x: 320, y: 80 },
      },
    ],
    edges: [{ id: 'e1', from: 'check', to: 'wait', on: 'success' }],
    containers: [],
  };
}

describe('pipelineCodeText / parsePipelineCode (#1573)', () => {
  it('round-trips a draft to an identical document, positions and connection ids included', () => {
    const d = draft();
    const back = parsePipelineCode(pipelineCodeText(d));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.doc).toEqual(d);
    // And printing it again gives the same bytes.
    expect(pipelineCodeText(back.doc)).toBe(pipelineCodeText(d));
  });

  it('prints the top-level keys in one fixed order, formatted', () => {
    const text = pipelineCodeText(draft());
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      'description',
      'annotations',
      'params',
      'variables',
      'outputs',
      'nodes',
      'edges',
      'containers',
    ]);
    expect(text.split('\n')[1]).toBe('  "description": "Checks the mode, then waits.",');
  });

  it('shows a secret only as its marker, never a value', () => {
    const text = pipelineCodeText(draft());
    expect(text).toContain('"$secret": "api-token"');
  });

  it('refuses text that is not JSON, on the line of the fault', () => {
    const lines = pipelineCodeText(draft()).split('\n');
    // Drop the comma after the description: line 3 then starts where a `,` or `}` belongs.
    lines[1] = lines[1]!.replace(/,$/, '');
    const out = parsePipelineCode(lines.join('\n'));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues).toEqual([
      { line: 3, message: "Not JSON: expected ',' or '}', found \"\\\"\"" },
    ]);
  });

  it('refuses an activity type the catalog lacks, on that node\'s "type" line', () => {
    const d = draft();
    d.nodes[1] = { ...d.nodes[1]!, type: 'no_such_activity' };
    const text = pipelineCodeText(d);
    const out = parsePipelineCode(text);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    const typeLine = text.split('\n').findIndex((l) => l.includes('"no_such_activity"')) + 1;
    expect(out.issues).toEqual([
      { line: typeLine, message: "nodes[1].type: unknown activity type 'no_such_activity'" },
    ]);
  });

  it('refuses a field the save does not know instead of dropping it', () => {
    const d = draft() as PipelineCodeSource & { concurrency?: number };
    const text = pipelineCodeText(d).replace('{\n', '{\n  "concurrency": 2,\n');
    const out = parsePipelineCode(text);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues).toHaveLength(1);
    expect(out.issues[0]!.line).toBe(2);

    const nodeKey = pipelineCodeText(draft()).replace(
      '"id": "wait",',
      '"id": "wait",\n      "colour": "red",',
    );
    const out2 = parsePipelineCode(nodeKey);
    expect(out2.ok).toBe(false);
    if (out2.ok) return;
    const keyLine = nodeKey.split('\n').findIndex((l) => l.includes('"colour"')) + 1;
    expect(out2.issues).toEqual([{ line: keyLine, message: 'nodes[1].colour: not a field here' }]);
  });

  it('places a schema refusal on the line of the path it names', () => {
    const text = pipelineCodeText(draft()).replace('"on": "success"', '"on": "sometimes"');
    const out = parsePipelineCode(text);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    const onLine = text.split('\n').findIndex((l) => l.includes('"sometimes"')) + 1;
    expect(out.issues.map((i) => i.line)).toContain(onLine);
  });
});

describe('scanJson (#1573)', () => {
  it('maps each value to its line, an object member on its key', () => {
    const scan = scanJson('{\n  "a": [\n    1,\n    {"b": true}\n  ]\n}');
    expect(scan.ok).toBe(true);
    if (!scan.ok) return;
    expect(lineOf(scan.lines, ['a'])).toBe(2);
    expect(lineOf(scan.lines, ['a', 0])).toBe(3);
    expect(lineOf(scan.lines, ['a', 1, 'b'])).toBe(4);
    // A path the text lacks lands on its deepest present part.
    expect(lineOf(scan.lines, ['a', 1, 'missing'])).toBe(4);
  });

  it.each([
    ['{"a": 1,}', 1],
    ['{\n"a": tru\n}', 2],
    ['[1, 2\n', 2],
    ['{"a": "x\ny"}', 1],
    ['{} extra', 1],
  ])('refuses %j on line %i', (text, line) => {
    const scan = scanJson(text);
    expect(scan.ok).toBe(false);
    if (scan.ok) return;
    expect(scan.line).toBe(line);
    expect(() => JSON.parse(text)).toThrow();
  });

  it('accepts what JSON.parse accepts', () => {
    for (const text of ['0', '-1.5e3', '"\\u00e9\\n"', 'null', '{"":[]}', ' [ {} , [ ] ] ']) {
      expect(scanJson(text).ok).toBe(true);
    }
  });
});

describe('lowerCodeSource (#1573 S2)', () => {
  it('prints a saved version in the shape the canvas opens it in, leaving the version alone', () => {
    const saved: PipelineCodeSource = {
      ...draft(),
      nodes: [
        {
          id: 'copy',
          type: FILE_COPY_ACTIVITY_TYPE,
          config: { source: 'in/a.csv', dest: 'out/a.csv' },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
    };
    const before = structuredClone(saved);
    const lowered = lowerCodeSource(saved);
    expect(lowered.nodes[0]?.type).toBe(COPY_FILES_ACTIVITY_TYPE);
    expect(lowered.nodes[0]?.position).toEqual({ x: 0, y: 0 });
    expect(saved).toEqual(before);
    // Lowering what is already lowered changes nothing, so a draft opened from
    // a version diffs against that version as unchanged.
    expect(pipelineCodeText(lowerCodeSource(lowered))).toBe(pipelineCodeText(lowered));
  });
});
