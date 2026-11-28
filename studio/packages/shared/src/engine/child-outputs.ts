import { isReturnValueNode, PIPELINE_RETURN_VALUE_OUTPUT } from '../catalog/types.js';
import type { Node, PipelineVersion } from '../schemas/pipeline.js';
import type { RunState } from './types.js';

/**
 * #796 (P3b), reshaped by #1483 — what a `call_pipeline` child run hands back
 * to its parent, i.e. the `outputs` on `call.returned`. Three keys, so nothing
 * a child produces can overwrite anything else:
 *
 *  - `outputs` — the child pipeline's NAMED outputs: the values its declared
 *    outputs' `value` expressions took when it finished, as recorded on its
 *    `run.finished` (`pipelineOutputs`). Read as
 *    `${nodes.<call>.output.outputs.<name>}`. `{}` when none has a value.
 *  - `nodes` — each child node's own output map, keyed by node id:
 *    `${nodes.<call>.output.nodes.<childNode>.<name>}`. Before #1483 these maps
 *    were merged into one, last-by-sorted-id winning, so two child nodes with an
 *    output of the same name silently overwrote each other.
 *  - `pipelineReturnValue` — present only when a *Pipeline return value* node
 *    succeeded (#1600 OR41 C12b), at the top level as in ADF.
 *
 * Iterating `doc.nodes` rather than `Object.keys(state.outputs)` is load-bearing:
 * `state.outputs` is keyed by node id AND by parallel-`foreach` INSTANCE keys
 * (`engine/instance-key.ts`), so a raw key walk would hand the parent per-item
 * internals of a loop body. A doc-node walk sees exactly the nodes an author drew.
 *
 * `pipelineReturnValue` is RESERVED: only a return-value node
 * (`isReturnValueNode`) contributes it, and a nested call's own (its
 * grandchild's) does not pass up, as in ADF. Two return nodes that both ran
 * resolve last-by-sorted-id, whole map. Absent when no return node succeeded, so
 * a parent reading a key fails its run, as ADF's does.
 *
 * A `failure` child still projects (the findings loop — `call.returned`'s
 * schema says so): whatever the child managed to produce is real, and the
 * parent's failure edge is what decides whether it may be used.
 */
export function projectChildRunOutputs(
  doc: Pick<PipelineVersion, 'nodes'>,
  state: Pick<RunState, 'outputs'>,
  pipelineOutputs: Record<string, unknown> = {},
): Record<string, unknown> {
  const returners = new Set(doc.nodes.filter(isReturnValueNode).map((n) => n.id));
  const ids = doc.nodes.map((n: Node) => n.id).sort();
  const nodes: Record<string, unknown> = {};
  let returnValue: { value: unknown } | undefined;
  for (const id of ids) {
    const nodeOutputs = state.outputs[id];
    if (nodeOutputs === undefined) continue;
    nodes[id] = nodeOutputs;
    if (returners.has(id) && PIPELINE_RETURN_VALUE_OUTPUT in nodeOutputs) {
      returnValue = { value: nodeOutputs[PIPELINE_RETURN_VALUE_OUTPUT] };
    }
  }
  return {
    outputs: pipelineOutputs,
    nodes,
    ...(returnValue !== undefined ? { [PIPELINE_RETURN_VALUE_OUTPUT]: returnValue.value } : {}),
  };
}
