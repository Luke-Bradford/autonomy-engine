import { useStore, type StoreApi } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { CanvasState } from './canvasStore';

/**
 * #1411 OR20 — the canvas store's shared multi-slice reads.
 *
 * A component that needs several doc slices reads them through ONE of these
 * picks wrapped in `useShallow`, not one `useStore` per slice: one
 * subscription, one consistent snapshot, and an object whose identity holds
 * while none of its slices changed — so it can key a memo or feed
 * `useDeferredValue`. Each pick returns the store's own arrays by reference;
 * the store copy-on-writes them, so a shallow compare is exact.
 * `canvasSelectors.test.ts` refuses a bare `(s) => s.nodes` subscription in
 * the canvas page's files.
 */

/** What the doc validator and the expression picker read: the graph, the
 * declared contract it is checked against, and the workspace's globals. */
export function selectGraph(s: CanvasState) {
  return {
    nodes: s.nodes,
    edges: s.edges,
    containers: s.containers,
    params: s.params,
    variables: s.variables,
    globals: s.globals,
  };
}
export type CanvasGraph = ReturnType<typeof selectGraph>;

/** The pipeline's declared inputs, results and variables. */
export function selectPipelineContract(s: CanvasState) {
  return { params: s.params, outputs: s.outputs, variables: s.variables };
}

/** The pipeline's General fields. */
export function selectPipelineGeneral(s: CanvasState) {
  return { description: s.description, annotations: s.annotations };
}

type Store = StoreApi<CanvasState>;

export function useCanvasGraph(store: Store): CanvasGraph {
  return useStore(store, useShallow(selectGraph));
}

export function usePipelineContract(store: Store) {
  return useStore(store, useShallow(selectPipelineContract));
}

export function usePipelineGeneral(store: Store) {
  return useStore(store, useShallow(selectPipelineGeneral));
}
