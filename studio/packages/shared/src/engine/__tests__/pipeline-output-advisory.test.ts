import { describe, expect, it } from 'vitest';
import type { PipelineOutput } from '../../schemas/pipeline.js';
import type { Node } from '../types.js';
import { validatePipelineDoc } from '../validate-pipeline.js';

/**
 * #842 — a pipeline output is produced only by its `value` expression, so one
 * declared without a value is never produced. That is a warning, not a refusal:
 * stored versions are immutable and could not be repaired in place.
 */

const NODE: Node = { id: 'a', type: 'agent_task', config: { task: 't' }, position: { x: 0, y: 0 } };

function doc(outputs: PipelineOutput[]) {
  return { params: [], nodes: [NODE], edges: [], containers: [], variables: [], outputs };
}

describe('pipeline outputs with no value (#842)', () => {
  it('warns for an output no value produces, and names it', () => {
    const advisories: string[] = [];
    validatePipelineDoc(doc([{ name: 'result', type: 'string' }]), { advisories });
    expect(advisories.join('\n')).toContain("output 'result'");
  });

  it('does not warn for an output that has a value', () => {
    const advisories: string[] = [];
    validatePipelineDoc(doc([{ name: 'result', type: 'string', value: '${nodes.a.output}' }]), {
      advisories,
    });
    expect(advisories.filter((m) => m.includes("output 'result'"))).toEqual([]);
  });

  it('never refuses the doc: the warning is not an error, with or without a sink', () => {
    const d = doc([{ name: 'result', type: 'string' }]);
    expect(validatePipelineDoc(d, { advisories: [] })).toEqual([]);
    expect(validatePipelineDoc(d)).toEqual([]);
  });
});
