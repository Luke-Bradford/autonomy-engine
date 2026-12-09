import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { selectGraph, selectPipelineContract } from './canvasSelectors';
import { createCanvasStore } from './canvasStore';

const HERE = import.meta.dirname;

/**
 * #1411 OR20 — no canvas component subscribes to a doc array with a bare
 * `useStore(store, (s) => s.nodes)`. A component that needs several slices reads
 * them through ONE `useShallow` pick (`canvasSelectors.ts`); one that needs a
 * part of a slice selects that part. The scan covers the canvas page's own
 * files, tests excluded.
 */
describe('canvas store reads', () => {
  it('no canvas component reads a doc array through a bare whole-slice selector', () => {
    const bare =
      /useStore\(\s*store,\s*\(s\)\s*=>\s*s\.(nodes|edges|containers|params|variables|globals|outputs|annotations)\s*\)/;
    const offenders = readdirSync(HERE)
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .flatMap((f) =>
        readFileSync(join(HERE, f), 'utf8')
          .split('\n')
          .flatMap((line, i) => (bare.test(line) ? [`${f}:${String(i + 1)}`] : [])),
      );
    expect(offenders).toEqual([]);
  });
});

describe('selectGraph / selectPipelineContract', () => {
  it('pick the slices by reference, so a shallow compare holds while none changed', () => {
    const store = createCanvasStore();
    const s = store.getState();
    expect(selectGraph(s)).toEqual({
      nodes: s.nodes,
      edges: s.edges,
      containers: s.containers,
      params: s.params,
      variables: s.variables,
      globals: s.globals,
    });
    expect(selectGraph(s).nodes).toBe(s.nodes);
    expect(selectPipelineContract(s)).toEqual({
      params: s.params,
      outputs: s.outputs,
      variables: s.variables,
    });
  });
});
