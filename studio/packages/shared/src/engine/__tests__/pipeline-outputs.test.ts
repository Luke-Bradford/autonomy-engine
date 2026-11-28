/**
 * #1483 — a pipeline's declared outputs get values: each output's `value` is a
 * `${}` expression, evaluated against the run's final state when it finishes
 * and recorded on `run.finished.outputs`. An Execute Pipeline parent reads it as
 * `${nodes.<call>.output.outputs.<name>}`.
 */
import { describe, expect, it } from 'vitest';
import { lowerPipelineNodes } from '../../catalog/lower.js';
import { createEngine } from '../reduce.js';
import type { EngineEvent, Node, PipelineVersion } from '../types.js';
import { substitute } from '../params.js';
import { validateDoc } from '../params.js';
import { projectChildRunOutputs } from '../child-outputs.js';
import { driveRun, type OutcomeResolver } from './helpers/run-driver.js';

const NODE: Node = {
  id: 'clean',
  type: 'agent_task',
  config: { task: 't', outputs: [{ name: 'rowsRead', type: 'number' }] },
  position: { x: 0, y: 0 },
};
const REJECTS: Node = { ...NODE, id: 'rejects', position: { x: 1, y: 0 } };

const rows: Record<string, number> = { clean: 66, rejects: 20 };
const resolve: OutcomeResolver = (nodeId, attemptId, runId) => ({
  type: 'node.succeeded',
  runId,
  nodeId,
  attemptId,
  outputs: { rowsRead: rows[nodeId] ?? 0 },
});

function finished(log: EngineEvent[]): Extract<EngineEvent, { type: 'run.finished' }> {
  const e = log.find((x) => x.type === 'run.finished');
  if (e === undefined || e.type !== 'run.finished') throw new Error('no run.finished');
  return e;
}

function engine(outputs: PipelineVersion['outputs']) {
  return createEngine({ nodes: lowerPipelineNodes([NODE, REJECTS]), edges: [], outputs });
}

describe('#1483 pipeline output values', () => {
  it('evaluates each valued output when the run finishes and records it on run.finished', () => {
    const e = engine([
      {
        name: 'total_rows',
        type: 'number',
        value: '${add(nodes.clean.output.rowsRead, nodes.rejects.output.rowsRead)}',
      },
      { name: 'declared_only', type: 'string' },
    ]);
    const { log, finish } = driveRun(e, { resolve });
    expect(finish?.outcome).toBe('success');
    const event = finished(log);
    expect(event.outputs).toEqual({ total_rows: 86 });
    expect(event.outputErrors).toBeUndefined();
  });

  it('an output that cannot be evaluated is reported, not made up', () => {
    const e = engine([
      { name: 'ok', type: 'number', value: '${nodes.clean.output.rowsRead}' },
      { name: 'bad', type: 'number', value: '${nodes.nope.output.rowsRead}' },
    ]);
    const event = finished(driveRun(e, { resolve }).log);
    expect(event.outcome).toBe('success');
    expect(event.outputs).toEqual({ ok: 66 });
    expect(Object.keys(event.outputErrors ?? {})).toEqual(['bad']);
  });

  it('a pipeline with no valued output records no outputs key (old logs unchanged)', () => {
    const event = finished(driveRun(engine([]), { resolve }).log);
    expect(event).not.toHaveProperty('outputs');
  });

  it('a parent reads the child output as ${nodes.call.output.outputs.total_rows}', () => {
    const e = engine([
      {
        name: 'total_rows',
        type: 'number',
        value: '${add(nodes.clean.output.rowsRead, nodes.rejects.output.rowsRead)}',
      },
    ]);
    const { state, log } = driveRun(e, { resolve });
    const projected = projectChildRunOutputs(
      { nodes: [NODE, REJECTS] },
      state,
      finished(log).outputs,
    );
    const ctx = {
      params: {},
      nodeOutputs: { call: projected },
      nodeStatuses: { call: 'succeeded' as const },
      run: {},
      trigger: {},
      variables: {},
      globals: {},
    };
    expect(substitute('${nodes.call.output.outputs.total_rows}', ctx as never, 0)).toBe(86);
    // Each child node's own outputs stay apart: no collision on `rowsRead`.
    expect(substitute('${nodes.call.output.nodes.clean.rowsRead}', ctx as never, 0)).toBe(66);
    expect(substitute('${nodes.call.output.nodes.rejects.rowsRead}', ctx as never, 0)).toBe(20);
  });

  it('save refuses an output value that does not parse', () => {
    const errors = validateDoc({
      params: [],
      nodes: lowerPipelineNodes([NODE]),
      edges: [],
      containers: [],
      variables: [],
      outputs: [
        { name: 'a', type: 'number', value: '${nodes.clean.output.rowsRead' },
        { name: 'b', type: 'number', value: '${nodes..rowsRead}' },
        { name: 'c', type: 'number', value: '${nodes.clean.output.rowsRead}' },
      ],
    });
    expect(errors.filter((m) => m.startsWith("output 'a' value"))).toHaveLength(1);
    expect(errors.filter((m) => m.startsWith("output 'b' value"))).toHaveLength(1);
    expect(errors.some((m) => m.startsWith("output 'c' value"))).toBe(false);
  });
});
