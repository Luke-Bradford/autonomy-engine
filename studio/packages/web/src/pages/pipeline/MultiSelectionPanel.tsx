import { useStore } from 'zustand';
import { createCanvasStore, selectionAllInactive, type Selection } from './canvasStore';
import { runCanvasCommand } from './canvasCommands';

/**
 * U21 — what the panel says when a marquee (or ⌘-click) has selected several
 * things at once.
 *
 * It reports the CONNECTIONS as well as the activities, because React Flow
 * selects every edge incident to a lassoed node, so a two-node marquee
 * routinely carries edges the operator did not aim at — and the delete below
 * removes them. Counting only the nodes would make that a surprise.
 *
 * Deleting a connection whose endpoints are both going anyway is not extra
 * destruction: `deleteNodesAndEdges` cascades those edges regardless.
 */
export function MultiSelectionPanel({
  store,
  selection,
  pipelineId,
  onNotice,
}: {
  store: ReturnType<typeof createCanvasStore>;
  selection: Selection[];
  pipelineId: string;
  onNotice: (message: string) => void;
}) {
  const activities = selection.filter((s) => s.kind === 'node').length;
  const allInactive = useStore(store, selectionAllInactive);
  const connections = selection.filter((s) => s.kind === 'edge').length;
  const parts = [
    `${activities} ${activities === 1 ? 'activity' : 'activities'}`,
    ...(connections > 0
      ? [`${connections} ${connections === 1 ? 'connection' : 'connections'}`]
      : []),
  ];

  return (
    <section className="property-panel" aria-label="Properties">
      <h2>{selection.length} selected</h2>
      <p className="page-hint">{parts.join(', ')}</p>
      {/* U21 — the bulk acts, in the order an operator reaches for them. Copy,
          Cut and Duplicate act on the ACTIVITIES only (an edge travels with the
          pair it joins, and an edge alone has nothing to copy into), which is
          why they are disabled when a marquee caught edges and nothing else.
          Cut is not Copy-then-Delete: it records what it removed around the
          activities, so a paste puts them back wired (#935, `cutSelection`). */}
      <button
        type="button"
        disabled={activities === 0}
        onClick={() => {
          const copied = store.getState().copySelection(pipelineId);
          onNotice(`Copied ${copied} ${copied === 1 ? 'activity' : 'activities'}.`);
        }}
      >
        Copy selection
      </button>
      <button
        type="button"
        disabled={activities === 0}
        onClick={() => {
          const cut = store.getState().cutSelection(pipelineId);
          onNotice(`Cut ${cut} ${cut === 1 ? 'activity' : 'activities'}.`);
        }}
      >
        Cut selection
      </button>
      <button
        type="button"
        disabled={activities === 0}
        onClick={() => {
          const made = store.getState().duplicateSelection();
          onNotice(`Duplicated ${made} ${made === 1 ? 'activity' : 'activities'}.`);
        }}
      >
        Duplicate selection
      </button>
      {/* #1694 OR42 (#1680) — every selected activity off, as one undo step;
          Activate once they all are, as the canvas's right-click says. */}
      <button
        type="button"
        disabled={activities === 0}
        onClick={() => {
          const cmd = allInactive ? 'activate' : 'deactivate';
          const result = runCanvasCommand(store, pipelineId, cmd);
          if (result.taken && result.notice !== null) onNotice(result.notice);
        }}
      >
        {allInactive ? 'Activate selection' : 'Deactivate selection'}
      </button>
      <button type="button" onClick={() => store.getState().deleteSelection()}>
        Delete selection
      </button>
    </section>
  );
}
