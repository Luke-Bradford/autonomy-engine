import { describe, expect, it } from 'vitest';
import {
  IF_ACTIVITY_TYPE,
  PipelineVersionSchema,
  codeDiffCounts,
  diffCodeLines,
  parsePipelineCode,
  pipelineCodeText,
  type PipelineVersion,
} from '@autonomy-studio/shared';
import { createCanvasStore } from './canvasStore';
import { STARTER_TEMPLATES } from './starterTemplates';
import { codeSourceOf, codeViewIssues, versionCodeText } from './pipelineCode';

function version(): PipelineVersion {
  return PipelineVersionSchema.parse({
    id: 'plv_1',
    resourceId: 'res_plv1',
    pipelineId: 'pl_1',
    version: 1,
    params: [{ name: 'mode', type: 'string', required: false, default: 'fast' }],
    outputs: [],
    nodes: [
      {
        id: 'n_if',
        type: IF_ACTIVITY_TYPE,
        config: { condition: "${equals(pipeline.params.mode, 'fast')}" },
        position: { x: 10, y: 20 },
      },
      { id: 'n_b', type: 'llm_call', config: { prompt: 'p' }, position: { x: 300, y: 20 } },
    ],
    edges: [{ id: 'e_1', from: 'n_if', to: 'n_b', on: 'success' }],
    containers: [],
    catalogVersion: 1,
    createdAt: 1,
  });
}

/** Text → parse → `replaceDoc`, as the Code view's Apply does. */
function apply(s: ReturnType<typeof createCanvasStore>, text: string): boolean {
  const parsed = parsePipelineCode(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return s.getState().replaceDoc(parsed.doc);
}

describe('the Code view and the canvas draft (#1573)', () => {
  it('canvas → JSON → canvas is lossless, and an unchanged Apply is not an edit', () => {
    const s = createCanvasStore();
    s.getState().loadVersion(version());
    const before = codeSourceOf(s.getState());
    expect(apply(s, pipelineCodeText(before))).toBe(false);
    expect(codeSourceOf(s.getState())).toEqual(before);
    expect(s.getState().past).toHaveLength(0);
    expect(s.getState().dirty).toBe(false);
  });

  it('every starter template round-trips through the Code view unchanged, positions included', () => {
    for (const template of STARTER_TEMPLATES) {
      const s = createCanvasStore();
      s.getState().loadVersion(null);
      s.getState().insertTemplate(template);
      const before = codeSourceOf(s.getState());
      const parsed = parsePipelineCode(pipelineCodeText(before));
      expect(parsed.ok ? parsed.doc : parsed.issues, template.id).toEqual(before);
      expect(apply(s, pipelineCodeText(before)), template.id).toBe(false);
      expect(codeSourceOf(s.getState()), template.id).toEqual(before);
    }
  });

  it('an edited If condition applies as ONE undo step, and Undo puts the old one back', () => {
    const s = createCanvasStore();
    s.getState().loadVersion(version());
    const text = pipelineCodeText(codeSourceOf(s.getState())).replace(
      "${equals(pipeline.params.mode, 'fast')}",
      "${equals(pipeline.params.mode, 'slow')}",
    );
    expect(apply(s, text)).toBe(true);
    const ifNode = () => s.getState().nodes.find((n) => n.id === 'n_if')!;
    expect(ifNode().config['condition']).toBe("${equals(pipeline.params.mode, 'slow')}");
    expect(s.getState().dirty).toBe(true);
    expect(s.getState().past).toHaveLength(1);

    s.getState().undo();
    expect(ifNode().config['condition']).toBe("${equals(pipeline.params.mode, 'fast')}");
    expect(s.getState().dirty).toBe(false);
  });

  it('moves a node when its position changes in the JSON', () => {
    const s = createCanvasStore();
    s.getState().loadVersion(version());
    const src = codeSourceOf(s.getState());
    const moved = {
      ...src,
      nodes: src.nodes.map((n) => (n.id === 'n_b' ? { ...n, position: { x: 900, y: 40 } } : n)),
    };
    expect(apply(s, pipelineCodeText(moved))).toBe(true);
    expect(s.getState().nodes.find((n) => n.id === 'n_b')!.position).toEqual({ x: 900, y: 40 });
  });

  it('drops the selection of an activity the applied document no longer has', () => {
    const s = createCanvasStore();
    s.getState().loadVersion(version());
    s.getState().setSelection([{ kind: 'node', id: 'n_b' }]);
    const src = codeSourceOf(s.getState());
    apply(
      s,
      pipelineCodeText({ ...src, nodes: src.nodes.filter((n) => n.id !== 'n_b'), edges: [] }),
    );
    expect(s.getState().selected).toEqual([]);
  });
});

describe('Changes since vN (#1573 S2)', () => {
  it('an untouched draft has no changes since the version it opened, though the canvas lowered it', () => {
    const v = version();
    const s = createCanvasStore();
    s.getState().loadVersion(v);
    const draft = pipelineCodeText(codeSourceOf(s.getState()));
    // The stored llm_call has no output contract; the canvas seeds one. Printed
    // raw, the version would differ from its own untouched draft.
    expect(pipelineCodeText(v)).not.toBe(draft);
    expect(versionCodeText(v)).toBe(draft);
    expect(codeDiffCounts(diffCodeLines(versionCodeText(v), draft))).toEqual({
      removed: 0,
      added: 0,
    });
  });

  it('an edit made on the canvas is the one changed line', () => {
    const v = version();
    const s = createCanvasStore();
    s.getState().loadVersion(v);
    const ifConfig = s.getState().nodes.find((n) => n.id === 'n_if')!.config;
    s.getState().updateNodeConfig('n_if', {
      ...ifConfig,
      condition: "${equals(pipeline.params.mode, 'slow')}",
    });
    const rows = diffCodeLines(versionCodeText(v), pipelineCodeText(codeSourceOf(s.getState())));
    const changed = rows.filter((r) => r.kind !== 'same');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      kind: 'changed',
      left: { text: expect.stringContaining("'fast'") as unknown },
      right: { text: expect.stringContaining("'slow'") as unknown },
    });
  });

  // #1857 — a stored Write file opens as Copy · Files as-is (#1600 C2a). An
  // edit applied from the JSON re-parses every node into the schema's key
  // order, so the lowered node must already be in it, or its `position` block
  // reads as moved: Demo 3 showed "5 lines removed, 5 lines added" for one edit.
  it('an edit applied from the JSON is the one changed line beside a lowered Write file', () => {
    const base = version();
    const v = PipelineVersionSchema.parse({
      ...base,
      nodes: [
        ...base.nodes,
        {
          id: 'n_w',
          type: 'file_write',
          connectionId: 'conn_fs',
          config: { path: '/data/out/summary.txt', content: 'hello' },
          position: { x: 600, y: 20 },
        },
      ],
    });
    const s = createCanvasStore();
    s.getState().loadVersion(v);
    expect(s.getState().nodes.find((n) => n.id === 'n_w')!.type).toBe('copy_files');
    const text = pipelineCodeText(codeSourceOf(s.getState())).replace("'fast'", "'slow'");
    expect(apply(s, text)).toBe(true);
    const rows = diffCodeLines(versionCodeText(v), pipelineCodeText(codeSourceOf(s.getState())));
    expect(codeDiffCounts(rows)).toEqual({ removed: 1, added: 1 });
  });
});

describe('codeViewIssues (#1573)', () => {
  it('places a doc-gate issue on its activity, at the field it names', () => {
    const s = createCanvasStore();
    s.getState().loadVersion(version());
    const text = pipelineCodeText(codeSourceOf(s.getState())).replace(
      "${equals(pipeline.params.mode, 'fast')}",
      '${pipeline.params.nope}',
    );
    const parsed = parsePipelineCode(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const issues = codeViewIssues(parsed.doc, parsed.lines, []);
    const exprLine = text.split('\n').findIndex((l) => l.includes('"condition"')) + 1;
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.line === exprLine)).toBe(true);
    expect(issues[0]!.message).toMatch(/nope/);
  });
});
