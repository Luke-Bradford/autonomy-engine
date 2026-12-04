import { useCallback } from 'react';
import { EdgePanel } from './EdgePanel';
import { MultiSelectionPanel } from './MultiSelectionPanel';
import { NodePanel } from './NodePanel';
import { useBigDocDeferred } from './useBigDocDeferred';
import { PipelinePanel } from './PipelinePanel';
import { useStore } from 'zustand';
import {
  CONTAINER_KIND_LABELS,
  type ConnectionPublic,
  type Dataset,
} from '@autonomy-studio/shared';
import type { ConnectionColumnRequest } from './connectionColumnRequest';
import { createCanvasStore, singleSelection } from './canvasStore';
import { ContainerPanel } from './ContainerPanel';
import { containerLabels } from './containerRules';
import { uiStore } from '../../stores/uiStore';
import { selectGraph, type CanvasGraph } from './canvasSelectors';
import { useShallow } from 'zustand/react/shallow';

/** The graph as the panel reads it while no edge or container is selected. */
const NO_GRAPH: CanvasGraph = {
  nodes: [],
  edges: [],
  containers: [],
  params: [],
  variables: [],
  globals: [],
};

/** Edits the currently-selected node, edge or container; empty when nothing is. */
export function PropertyPanel({
  store,
  connections,
  datasets,
  pipelineId,
  onNotice,
  onConnectionColumn,
}: {
  store: ReturnType<typeof createCanvasStore>;
  connections: ConnectionPublic[];
  datasets: Dataset[];
  pipelineId: string;
  onNotice: (message: string) => void;
  onConnectionColumn: (request: ConnectionColumnRequest, opener: HTMLElement) => void;
}) {
  // #1411 OR20 — deferred on a big doc: a click paints its selection first,
  // and the panel for it (a whole form, mounted fresh) follows in a background
  // render. Mounted in the click's own render, on a 200-node pipeline that form
  // was most of the click's latency.
  const selection = useBigDocDeferred(
    useStore(store, (s) => s.selected),
    useStore(store, (s) => s.nodes.length),
  );
  // #1411 OR20 — subscribe to what the panel on show reads, and no more. With
  // nothing selected, or one activity, the panel no longer re-renders on every
  // edit anywhere in the graph: an activity is read alone (its object keeps its
  // identity while it is unchanged), and the whole graph is read only for an
  // edge or a container, whose panels take it.
  const one = singleSelection(selection);
  const node = useStore(store, (s) =>
    one?.kind === 'node' ? s.nodes.find((n) => n.id === one.id) : undefined,
  );
  const { nodes, edges, containers, params, variables, globals } = useStore(
    store,
    useShallow((s) =>
      one?.kind === 'edge' || one?.kind === 'container' ? selectGraph(s) : NO_GRAPH,
    ),
  );
  // #852 / #844 — the dock's tab choices live HERE, above the panels, because
  // `NodePanel` is keyed per node: selecting another activity remounts it, and
  // the operator should land on the tab they were using, as ADF does. #1475 —
  // in `uiStore`, so that holds across a reload and across pipelines too.
  const panelFocus = useStore(store, (s) => s.panelFocus);
  const clearPanelFocus = useCallback(() => store.getState().clearPanelFocus(), [store]);
  const nodeTab = useStore(uiStore, (s) => s.dockNodeTab);
  const setNodeTab = useStore(uiStore, (s) => s.setDockNodeTab);
  const pipelineTab = useStore(uiStore, (s) => s.dockPipelineTab);
  const setPipelineTab = useStore(uiStore, (s) => s.setDockPipelineTab);
  const pipelinePanel = <PipelinePanel store={store} tab={pipelineTab} onTab={setPipelineTab} />;

  // U21 — a marquee selects many, and the editor below edits ONE. `singleSelection`
  // is the seam: many is its own state with its own panel, not "the first one".
  if (selection.length > 1) {
    return (
      <MultiSelectionPanel
        store={store}
        selection={selection}
        pipelineId={pipelineId}
        onNotice={onNotice}
      />
    );
  }
  const selected = singleSelection(selection);
  if (!selected) return pipelinePanel;

  if (selected.kind === 'edge') {
    const edge = edges.find((e) => e.id === selected.id);
    // A selection pointing at an element that no longer exists is, from the
    // operator's side, indistinguishable from having nothing selected — so it
    // gets the same pipeline-level panel as the `!selected` branch above.
    if (!edge) return pipelinePanel;
    // Keyed like `NodePanel`: `EdgePanel` holds a DRAFT for the bounce cap, and
    // selecting a different edge must not carry the previous one's half-typed
    // text (or its error) onto it.
    return <EdgePanel key={edge.id} store={store} edge={edge} nodes={nodes} edges={edges} />;
  }

  if (selected.kind === 'container') {
    const container = containers.find((c) => c.id === selected.id);
    if (!container) return pipelinePanel;
    // Keyed for the same reason the other two are: the form holds a draft per
    // field, and configuring a different container must not carry the previous
    // one's half-typed values (or its error) onto it.
    return (
      <ContainerPanel
        key={container.id}
        container={container}
        nodes={nodes}
        edges={edges}
        containers={containers}
        params={params}
        variables={variables}
        globals={globals}
        onApply={(next) => store.getState().updateContainer(container.id, next)}
        onGeneral={(patch) => store.getState().setContainerGeneral(container.id, patch)}
        onUserProperties={(rows, coalesceKey) =>
          store.getState().setContainerUserProperties(container.id, rows, coalesceKey)
        }
        focusRequest={panelFocus?.id === container.id ? panelFocus.field : undefined}
        onFocusDone={clearPanelFocus}
        onCopy={() => {
          if (store.getState().copyContainer(container.id, pipelineId)) {
            onNotice(
              `Copied ${containerLabels(containers).get(container.id) ?? CONTAINER_KIND_LABELS[container.kind]}.`,
            );
          }
        }}
        onDuplicate={() => {
          if (store.getState().duplicateContainer(container.id) !== null) {
            onNotice(
              `Duplicated ${containerLabels(containers).get(container.id) ?? CONTAINER_KIND_LABELS[container.kind]}.`,
            );
          }
        }}
      />
    );
  }

  if (!node) return pipelinePanel;
  return (
    <NodePanel
      // #1600 C1a — and the type: Copy's toggle changes it, and the panel's
      // draft belongs to the old mode's settings, so it starts over.
      key={`${node.id}:${node.type}`}
      store={store}
      connections={connections}
      datasets={datasets}
      nodeId={node.id}
      nodeType={node.type}
      config={node.config}
      connectionId={node.connectionId}
      call={node.call}
      tab={nodeTab ?? undefined}
      onTab={setNodeTab}
      onConnectionColumn={onConnectionColumn}
    />
  );
}
