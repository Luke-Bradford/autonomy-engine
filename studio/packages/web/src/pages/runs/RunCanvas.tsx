import { createContext, memo, useContext, useEffect, useMemo } from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  type Node as FlowNode,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { Dataset, RunState } from '@autonomy-studio/shared';
import { ActivityCardBody } from '../pipeline/ActivityCardBody';
import { datasetNameLookup } from '../pipeline/activitySummary';
import type { NodeActivity } from './runSummary';
import { LiveElapsed } from './NodeDuration';
import { EdgeMarkers } from '../pipeline/EdgeMarkers';
import { portsFromIds, TARGET_PORT_ID } from '../pipeline/ports';
import { SourcePorts } from '../pipeline/SourcePorts';
import { FIT_VIEW_OPTIONS } from '../pipeline/containerLayout';
import {
  activityNodeName,
  mergeRunNodes,
  NO_STATUS_LABEL,
  runCards,
  runFlowEdges,
  runFlowNodes,
  runNodeHeight,
  toneClass,
  type RunContainerData,
  type RunDoc,
  type RunNodeData,
} from './runFlow';

/**
 * U11 — the authored graph, drawn with a run's state over it.
 *
 * A SEPARATE renderer from the author canvas, deliberately, and the alternative
 * was considered first: `FlowCanvas` takes a `CanvasState` store, so the monitor
 * could have hydrated one with `loadVersion` and passed a `readOnly` flag. Three
 * things make that wrong rather than merely inelegant:
 *
 *  1. `loadVersion` is LOSSY BY DESIGN — it lowers nodes through the catalog and
 *     DROPS an edge whose endpoint resolves to neither a node nor a container,
 *     so the author sees the contract a save would mint. Correct there; wrong
 *     here. The projection is folded over the SERVER's doc, so an edge the store
 *     silently removed would leave a node marked `skipped` with no visible cause
 *     — the overlay disagreeing with the graph beneath it is the one failure
 *     this view exists to prevent.
 *  2. React Flow's interaction flags (`nodesDraggable` and friends) never reach
 *     a custom node's own DOM, so a `readOnly` `FlowCanvas` would still render
 *     the container's ✕ delete button — a live graph EDIT on a monitor.
 *  3. Every future author affordance would have to remember the monitor.
 *
 * What is shared is what must not diverge, and it is shared as CODE rather than
 * by convention: the geometry (`containerRects`, `containerHandles`,
 * `UNMEASURED_NODE_SIZE`), the edge vocabulary and its one `EdgeMarkers` def
 * set, the port ids, the node label rule, and the CSS classes — all reached
 * through `runFlow.ts`. The ONE handler it wires is `onNodesChange`, and only so
 * React Flow's own measurements land back on the node objects (see below) — no
 * gesture on this canvas can author anything, because nothing here reads from or
 * writes to a canvas store.
 */

/**
 * An activity with its run status. Reuses `.flow-node` (and `.flow-node-sub`)
 * so the box, type scale and spacing are the author canvas's, with the status
 * carried by an ADDITIONAL class rather than by overriding anything.
 *
 * The status word is rendered as TEXT beside the colour. Ten engine statuses
 * share five hues, so colour alone would collapse `retry_pending`,
 * `wait_pending`, `external_wait_pending` and `waiting` into one indistinguish-
 * able amber. Colour narrows it to a family; the label says which member.
 *
 * The word comes from `nodeStatus.ts` (U25), which the run TABLE renders
 * through as well — so the two surfaces cannot describe one node differently.
 * That map is also what turns those four into distinct sentences rather than
 * four spellings of "held".
 */
/** #1484 M2 — what opens an activity run from the graph, and which nodes have
 * one. Through context rather than node `data`: `sameRenderedData` compares
 * data members by identity, and a callback there would tie every node's
 * re-render to the page's. */
interface RunNodeOpen {
  openable: ReadonlySet<string>;
  open: (nodeId: string, opener: HTMLElement) => void;
}
const RunNodeOpenContext = createContext<RunNodeOpen | null>(null);

const RunActivityNode = memo(function RunActivityNode({ id, data }: NodeProps) {
  const d = data as RunNodeData;
  const opener = useContext(RunNodeOpenContext);
  /* U19 — rebuilt from the ONE string `data` carries, not from an array: see
     `RunNodeData.portIds`. Memoised on that string so the ports keep their
     identity across the events that leave a node's rendering unchanged. */
  const ports = useMemo(() => portsFromIds(d.portIds), [d.portIds]);
  return (
    <div
      className={`flow-node run-node${toneClass('run-node', d.tone)}${d.selected ? ' run-node--selected' : ''}`}
      style={{ height: runNodeHeight(ports.length) }}
    >
      <Handle type="target" id={TARGET_PORT_ID} position={Position.Left} />
      <span className="run-node-card">
        <ActivityCardBody
          type={d.card.type}
          title={d.title}
          summary={d.card.summary}
          badges={d.card.badges}
          description={d.card.description}
        />
      </span>
      {/* #903 — no run behind this view means no status line at all, rather
          than the "not projected" that a null `status` means when there IS a
          run. The two absences are different facts and only `data` can tell
          them apart here. */}
      {d.showStatus && (
        <span className="run-node-foot">
          <span className="flow-node-sub run-node-status">{d.status ?? NO_STATUS_LABEL}</span>
          {/* #1394 OR3 — the duration and rows this run measured, beside the
              word rather than inside it: the status span's text is the U25
              vocabulary the activity runs share, and stays exactly that. */}
          {/* #1400 OR9 — a running card counts up beside its live rows; the
              clock lives in `LiveElapsed`, so a tick re-renders this card only. */}
          {(d.facts !== null || d.liveStart !== null) && (
            <span className="run-node-facts" title={d.facts ?? undefined}>
              {d.liveStart !== null && <LiveElapsed startedAtMs={d.liveStart} />}
              {d.liveStart !== null && d.facts !== null && ' · '}
              {d.facts}
            </span>
          )}
        </span>
      )}
      <SourcePorts ports={ports} />
      {/* #1484 M2 — the node opens its activity run in the drawer. A real
          button over the whole card rather than React Flow's `onNodeClick`:
          React Flow answers a key on a node only when the node is selectable,
          and this canvas has none. Absolutely placed, so it adds nothing to the
          card's layout; `nopan` so a drag that starts on it does not pan the
          canvas and then open the drawer on release. Only a node with an
          activity run has one, so it never opens nothing. */}
      {opener?.openable.has(id) && (
        <button
          type="button"
          className="run-node-open nopan"
          aria-label={`Open activity run: ${activityNodeName(d)}`}
          onClick={(event) => opener.open(id, event.currentTarget)}
        />
      )}
    </div>
  );
});

/**
 * A container box with its run status. The author canvas's box, minus the
 * delete button — the reason this file exists rather than a `readOnly` prop.
 */
const RunContainerNode = memo(function RunContainerNode({ data }: NodeProps) {
  const d = data as RunContainerData;
  const ports = useMemo(() => portsFromIds(d.portIds), [d.portIds]);
  return (
    <div
      className={`flow-container run-container${toneClass('run-container', d.tone)}${d.selected ? ' run-container--selected' : ''}`}
    >
      <Handle type="target" id={TARGET_PORT_ID} position={Position.Left} />
      <span
        className="flow-container-label"
        title={d.description === undefined ? undefined : `${d.name}\n\n${d.description}`}
        aria-description={d.description}
      >
        {d.name}
        {d.status !== null && ` · ${d.status}`}
        {d.round !== null && d.round > 0 && ` · round ${d.round}`}
        {d.items !== null && ` · ${d.items}`}
      </span>
      <SourcePorts ports={ports} />
    </div>
  );
});

// Module-level for a stable identity — a new object each render re-mounts every
// node and warns (the same constraint the author canvas records).
const nodeTypes = { runActivity: RunActivityNode, runContainer: RunContainerNode };

export interface RunCanvasProps {
  /** The immutable version the run is bound to — R1's `pipelineVersion`. */
  doc: RunDoc;
  /** The projected run state, or `null` for "not projected (yet)". */
  state: RunState | null;
  /**
   * `false` when there is NO run behind this doc — the version history's
   * read-only preview (#903). Every run-status word is then suppressed, on the
   * boxes and in the accessible names.
   *
   * This is what makes the component's second consumer honest rather than
   * merely convenient: the docblock above argues that the status label is the
   * whole reason this renderer exists instead of a `readOnly FlowCanvas`, and
   * a viewer that kept it would tell an operator inspecting a stored version
   * that its nodes are "not projected" — a sentence about a run that does not
   * exist.
   */
  showStatus?: boolean;
  /**
   * #1394 OR3 — the page's per-node activity rows (`deriveNodeActivity`, as
   * reconciled), for each card's duration and row count. Absent on a view with
   * no run behind it.
   */
  activity?: readonly NodeActivity[];
  /** #1400 OR9 — the page would hear a node settle, so running cards count up
   * (`RunFlowOptions.live`). */
  live?: boolean;
  /** #1394 OR3 — the workspace's datasets, so a Copy card can name its source
   * and sink rather than reading "a dataset". */
  datasets?: readonly Dataset[];
  /** #1541 — the node or container to mark selected (`RunFlowOptions.selectedId`). */
  selectedNodeId?: string;
  /** #1484 M2 — open an activity node's run, given the button that asked so
   * focus can go back to it. Only nodes in `openableNodeIds` offer it. */
  onOpenNode?: (nodeId: string, opener: HTMLElement) => void;
  openableNodeIds?: ReadonlySet<string>;
}

/**
 * The graph, with the run over it — and, since #903, the same graph with NO run
 * over it, which is what the authoring page's version-history preview needs.
 * Self-contained: it supplies its own `ReactFlowProvider`, because the
 * `useReactFlow` family throws without one and neither page has a canvas shell
 * to inherit it from.
 *
 * The second consumer is on the AUTHOR side despite the run-shaped name, and
 * that is reuse rather than a mis-fit: every argument the docblock above makes
 * for this renderer over a `readOnly FlowCanvas` — no store, no handlers, no
 * lossy `loadVersion` between the doc and the screen — is an argument a
 * read-only version preview makes too, and `loadVersion` dropping edges is
 * exactly what a version preview must not do.
 */
export function RunCanvas({
  doc,
  state,
  showStatus = true,
  activity,
  live = false,
  datasets,
  selectedNodeId,
  onOpenNode,
  openableNodeIds,
}: RunCanvasProps) {
  /* React Flow owns the VIEW array so it can attach and KEEP each node's
     measured dimensions across renders — the author canvas holds them the same
     way, and for the same reason. `onNodesChange` is wired for that alone: with
     every interaction affordance off, a dimension change is the only change
     React Flow can produce here. */
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);
  const edges = useMemo(() => runFlowEdges(doc), [doc]);

  /* Built once per doc and dataset list, so each card keeps its identity across
     run events and `mergeRunNodes` still sees an unchanged node as unchanged. */
  const cards = useMemo(() => runCards(doc, datasetNameLookup(datasets ?? [])), [doc, datasets]);
  const activityById = useMemo(
    () => (activity === undefined ? undefined : new Map(activity.map((a) => [a.nodeId, a]))),
    [activity],
  );

  useEffect(() => {
    setNodes((prev) =>
      mergeRunNodes(
        prev,
        runFlowNodes(doc, state, {
          showStatus,
          cards,
          activity: activityById,
          live,
          selectedId: selectedNodeId,
        }),
      ),
    );
  }, [doc, state, showStatus, cards, activityById, live, selectedNodeId, setNodes]);

  const opener = useMemo<RunNodeOpen | null>(
    () =>
      onOpenNode === undefined || openableNodeIds === undefined
        ? null
        : { openable: openableNodeIds, open: onOpenNode },
    [onOpenNode, openableNodeIds],
  );

  return (
    <div className="run-canvas" data-testid="run-canvas">
      <RunNodeOpenContext.Provider value={opener}>
        <ReactFlowProvider>
          <EdgeMarkers />
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            /* Read-only, stated on every axis rather than inferred from the fact
             that nothing here would act on an interaction. `onNodesChange` above
             carries measurements, and would happily carry a drag or a selection
             too — these are what stop one being produced in the first place. */
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            /* `null` disables the key entirely — RF's default is Backspace, and a
             delete gesture on a monitor is not a no-op worth risking. */
            deleteKeyCode={null}
            onlyRenderVisibleElements
            fitView
            fitViewOptions={FIT_VIEW_OPTIONS}
            proOptions={{ hideAttribution: true }}
          >
            <Background />
            {/* `showInteractive={false}` removes the lock toggle — it flips
              `nodesDraggable`/`elementsSelectable` back ON, which would undo
              every line above from the UI. */}
            <Controls showInteractive={false} fitViewOptions={FIT_VIEW_OPTIONS} />
          </ReactFlow>
        </ReactFlowProvider>
      </RunNodeOpenContext.Provider>
    </div>
  );
}
