import { describe, expect, it } from 'vitest';
import { projectChildRunOutputs } from '../child-outputs.js';
import { instanceKey } from '../instance-key.js';
import type { RunState } from '../types.js';

/** A doc shaped just enough for the projection — it reads node ids only. */
function doc(...ids: string[]): { nodes: { id: string }[] } {
  return { nodes: ids.map((id) => ({ id })) };
}

function state(outputs: Record<string, Record<string, unknown>>): Pick<RunState, 'outputs'> {
  return { outputs } as Pick<RunState, 'outputs'>;
}

describe('#796 / #1483 projectChildRunOutputs', () => {
  it('keeps each child node output map under nodes.<id>', () => {
    const out = projectChildRunOutputs(
      doc('fetch', 'parse') as never,
      state({ fetch: { body: 'raw' }, parse: { count: 2 } }),
    );
    expect(out).toEqual({ outputs: {}, nodes: { fetch: { body: 'raw' }, parse: { count: 2 } } });
  });

  it('two child nodes with the same output name no longer collide (#1483)', () => {
    // Before #1483 the maps were merged last-wins, so `rejects`' 20 silently
    // overwrote `clean`'s 66. Keyed by node id, both survive, in any doc order.
    const forward = projectChildRunOutputs(
      doc('clean', 'rejects') as never,
      state({ clean: { rowsRead: 66 }, rejects: { rowsRead: 20 } }),
    );
    const reversed = projectChildRunOutputs(
      doc('rejects', 'clean') as never,
      state({ clean: { rowsRead: 66 }, rejects: { rowsRead: 20 } }),
    );
    expect(forward['nodes']).toEqual({ clean: { rowsRead: 66 }, rejects: { rowsRead: 20 } });
    expect(reversed).toEqual(forward);
  });

  it("hands the child's named pipeline outputs over under outputs (#1483)", () => {
    const out = projectChildRunOutputs(doc('clean') as never, state({ clean: { rowsRead: 66 } }), {
      total_rows: 86,
    });
    expect(out['outputs']).toEqual({ total_rows: 86 });
  });

  it('does NOT leak a parallel-foreach INSTANCE key into the parent', () => {
    // `state.outputs` is keyed by node id AND by `<nodeId>@<i>` instance keys; a
    // raw key walk would hand the caller per-item loop internals.
    const body = 'body';
    const out = projectChildRunOutputs(
      doc('body', 'summary') as never,
      state({
        [instanceKey(body, 0)]: { item: 'first' },
        [instanceKey(body, 1)]: { item: 'second' },
        summary: { total: 2 },
      }),
    );
    expect(out).toEqual({ outputs: {}, nodes: { summary: { total: 2 } } });
  });

  it('is empty for a child that produced nothing, and never invents a declared name', () => {
    expect(projectChildRunOutputs(doc('a', 'b') as never, state({}))).toEqual({
      outputs: {},
      nodes: {},
    });
  });

  it('projects what a FAILED child managed to produce (the findings loop)', () => {
    // `call.returned`'s schema permits outputs on a failure; the parent's failure
    // edge decides whether they may be used, not this function.
    expect(
      projectChildRunOutputs(doc('scan') as never, state({ scan: { findings: ['x'] } })),
    ).toEqual({ outputs: {}, nodes: { scan: { findings: ['x'] } } });
  });
});
