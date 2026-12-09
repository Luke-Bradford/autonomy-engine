import { useContext, useId, useRef, type CSSProperties, type RefObject } from 'react';
import { useStore } from 'zustand';
import {
  ArrowMaximizeRegular,
  ArrowMinimizeRegular,
  ChevronDownRegular,
  ChevronRightRegular,
  ChevronUpRegular,
  PanelBottomRegular,
  PanelRightRegular,
} from '@fluentui/react-icons';
import type { ConnectionPublic, Dataset } from '@autonomy-studio/shared';
import { createCanvasStore, singleSelection } from './canvasStore';
import type { ConnectionColumnRequest } from './connectionColumnRequest';
import { DockPasteButton } from './DockPasteButton';
import { isDockDrawerEscape } from './dockExpand';
import { DOCK_HEIGHT_VAR, DOCK_WIDTH_VAR } from './DockSplitter';
import { EditorRunDrawer } from './editorRun';
import { EditorRunContext } from './editorRunContext';
import { warningCountLabel } from './issueContext';
import { PROBLEMS_WIDTH_VAR, ProblemsSplitter } from './ProblemsSplitter';
import { PropertyPanel } from './PropertyPanel';
import { uiStore } from '../../stores/uiStore';
import { Status } from '../../shell/announcer';

/**
 * #852 / #844 — U7's property dock: its header strip (the name, the Problems
 * toggle and the dock's acts), the selection's property panel, and the
 * Problems list beside or under it. The splitter that resizes it stays with the
 * canvas, which owns the column it splits.
 *
 * #852 / #1475 — whether it is folded, where it sits and how big it is are
 * per-viewer preferences in `uiStore`, read here. `expanded` and `problemsOpen`
 * are the canvas's, because it changes them too (Validate opens Problems, and
 * a selection from the Problems list unfolds the dock).
 */
export function PropertyDock({
  store,
  pipelineId,
  connections,
  datasets,
  onNotice,
  onConnectionColumn,
  busy,
  dockId,
  dockRef,
  expanded,
  onExpandedChange,
  problemsOpen,
  onProblemsOpenChange,
  issues,
  warnings,
}: {
  store: ReturnType<typeof createCanvasStore>;
  pipelineId: string;
  connections: ConnectionPublic[];
  datasets: Dataset[];
  onNotice: (message: string) => void;
  onConnectionColumn: (request: ConnectionColumnRequest, opener: HTMLElement) => void;
  /** Paste is refused while another action holds the editor (`previewLocked`). */
  busy: boolean;
  /** The canvas's, because the splitter beside the dock names it too. */
  dockId: string;
  dockRef: RefObject<HTMLDivElement | null>;
  /** #1477 OR29 — the dock expanded over the canvas. */
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  problemsOpen: boolean;
  onProblemsOpenChange: (open: boolean) => void;
  /** Save-blocking problems. */
  issues: readonly string[];
  /** #1669 — problems that save but fail or skip at run. */
  warnings: readonly string[];
}) {
  const dockOpen = useStore(uiStore, (s) => s.dockOpen);
  const setDockOpen = useStore(uiStore, (s) => s.setDockOpen);
  const dockHeight = useStore(uiStore, (s) => s.dockHeight);
  const dockPosition = useStore(uiStore, (s) => s.dockPosition);
  const setDockPosition = useStore(uiStore, (s) => s.setDockPosition);
  const dockWidth = useStore(uiStore, (s) => s.dockWidth);
  const problemsWidth = useStore(uiStore, (s) => s.problemsWidth);
  const dockBodyId = useId();
  const dockBodyRef = useRef<HTMLDivElement>(null);
  const problemsId = useId();
  // #1694 OR42 — the canvas closes `problemsOpen` once nothing is left to list.
  const hasProblems = issues.length + warnings.length > 0;
  const problemsShown = problemsOpen && hasProblems;
  // #852 — read by the folded dock's toggle, so a selection made while the
  // properties are folded away still gets a visible answer.
  const selectedCount = useStore(store, (s) => s.selected.length);
  const foldLabel = dockOpen
    ? 'Hide properties'
    : selectedCount > 0
      ? `Show properties (${String(selectedCount)} selected)`
      : 'Show properties';

  return (
    <div
      id={dockId}
      ref={dockRef}
      className={dockOpen ? 'property-dock' : 'property-dock property-dock--collapsed'}
      /* #1477 OR29 — Escape returns an expanded dock to its place,
       with the same tree and so the same drafts. The dock only
       catches that Escape as it bubbles up from its controls. */
      role="presentation"
      onKeyDown={(e) => {
        if (!expanded || !isDockDrawerEscape(e)) {
          return;
        }
        e.preventDefault();
        onExpandedChange(false);
      }}
      /* Written from the stored preference on EVERY render, so a
       reload paints the operator's height first time rather than
       the default and then a jump. `null` leaves the CSS default. */
      style={
        {
          ...(dockHeight === null ? {} : { [DOCK_HEIGHT_VAR]: `${String(dockHeight)}px` }),
          ...(dockWidth === null ? {} : { [DOCK_WIDTH_VAR]: `${String(dockWidth)}px` }),
        } as CSSProperties
      }
    >
      {/* #1594 OR40 S2b — the strip: the dock's name and the
      Problems disclosure on the left, its acts as icon buttons on
      the right. Properties and Problems are NOT tabs: Problems is
      shown WITH the properties (a resizable column beside them,
      #1475, or stacked under them in a right-hand dock), so tab
      semantics — one panel at a time — would be false. */}
      <div className="property-dock__header">
        <span className="property-dock__title">Properties</span>
        {/* Folded, a selection would otherwise change nothing on screen
      but the canvas highlight. The dock does NOT reopen by itself:
      the operator folded it to look at the graph, and a click or a
      drag selects — so the strip says what is waiting instead. */}
        {!dockOpen && selectedCount > 0 && (
          <span className="property-dock__note" aria-hidden="true">
            {String(selectedCount)} selected
          </span>
        )}
        {/* #1393 — the count is on the header, so a folded dock still
      says why Save is refused. Opening Problems from a folded
      dock opens the dock too: a toggle whose effect is hidden
      would read as broken. #1694 OR42 — with nothing to list it
      does nothing, and says so, rather than open an empty column. */}
        <button
          type="button"
          className="subtle"
          aria-expanded={dockOpen && problemsShown}
          aria-controls={problemsId}
          aria-disabled={hasProblems ? undefined : true}
          title={hasProblems ? undefined : 'No problems'}
          onClick={() => {
            if (!hasProblems) return;
            if (!dockOpen) {
              setDockOpen(true);
              onProblemsOpenChange(true);
            } else onProblemsOpenChange(!problemsOpen);
          }}
        >
          Problems{' '}
          <span className={issues.length > 0 ? 'count-badge count-badge--error' : 'count-badge'}>
            {issues.length}
          </span>
          {warnings.length > 0 && (
            <span className="count-badge count-badge--warning">
              {warnings.length}
              <span className="visually-hidden">
                {' '}
                {warnings.length === 1 ? 'warning' : 'warnings'}
              </span>
            </span>
          )}
        </button>
        {/* #1477 OR29 — U21's Paste, moved here from a full-width
        bar in the nothing-selected panel; then Expand, the dock's
        position and its fold, at the row's far end. */}
        <span className="property-dock__acts">
          <DockPasteButton store={store} pipelineId={pipelineId} onNotice={onNotice} busy={busy} />
          {/* #1477 OR29 — room for a long form (a prompt, a mapping,
          JSON): the same panel, expanded over the canvas. Like the
          position toggle, the name says where it goes. */}
          {dockOpen && (
            <button
              type="button"
              className="icon-button"
              aria-label={expanded ? 'Back to dock' : 'Expand properties'}
              title={expanded ? 'Back to dock (Esc)' : 'Expand properties'}
              aria-controls={dockId}
              onClick={() => onExpandedChange(!expanded)}
            >
              {expanded ? (
                <ArrowMinimizeRegular aria-hidden="true" />
              ) : (
                <ArrowMaximizeRegular aria-hidden="true" />
              )}
            </button>
          )}
          {/* #1475 OR27 — the label names where the dock GOES, so it
          needs no pressed state on top. Offered folded too: it
          decides where the dock opens. Not while expanded, when
          moving it would change nothing on screen. */}
          {!expanded && (
            <button
              type="button"
              className="icon-button"
              aria-label={dockPosition === 'right' ? 'Dock to bottom' : 'Dock to right'}
              title={dockPosition === 'right' ? 'Dock to bottom' : 'Dock to right'}
              onClick={() => setDockPosition(dockPosition === 'right' ? 'bottom' : 'right')}
            >
              {dockPosition === 'right' ? (
                <PanelBottomRegular aria-hidden="true" />
              ) : (
                <PanelRightRegular aria-hidden="true" />
              )}
            </button>
          )}
          {/* The fold. Its chevron points where the dock goes: down
          (or right, docked right or expanded) to hide it, up to
          show it — a folded dock is always a strip under the
          canvas. Folded with a selection, the name carries the
          count the note beside the title shows. */}
          <button
            type="button"
            className="icon-button"
            aria-expanded={dockOpen}
            aria-controls={dockBodyId}
            aria-label={foldLabel}
            title={foldLabel}
            onClick={() => setDockOpen(!dockOpen)}
          >
            {!dockOpen ? (
              <ChevronUpRegular aria-hidden="true" />
            ) : dockPosition === 'right' || expanded ? (
              <ChevronRightRegular aria-hidden="true" />
            ) : (
              <ChevronDownRegular aria-hidden="true" />
            )}
          </button>
        </span>
        {/* The page's ONE announcer of a blocked save (#1249). Here
        in the always-shown header, not on the list: the list is
        `hidden` whenever Problems or the dock is folded, and a
        `display: none` region announces nothing. Always mounted,
        because a live region is announced only if it already
        exists when its content changes. */}
        <Status as="span" className="visually-hidden">
          {issues.length > 0
            ? `${String(issues.length)} validation issue(s) — fix these to save.`
            : ''}
        </Status>
      </div>
      {/* HIDDEN, not unmounted, when collapsed: the panel holds drafts
      (an unapplied config form, a half-typed param) that closing
      the dock to look at the graph must not throw away. */}
      <div
        id={dockBodyId}
        ref={dockBodyRef}
        className="property-dock__body"
        hidden={!dockOpen}
        /* #1475 — from the stored preference on every render, like
         the dock's height, so a reload paints it first time. */
        style={{ [PROBLEMS_WIDTH_VAR]: `${String(problemsWidth)}px` } as CSSProperties}
      >
        <SelectedRunDrawer store={store} />
        <PropertyPanel
          store={store}
          connections={connections}
          datasets={datasets}
          pipelineId={pipelineId}
          onNotice={onNotice}
          onConnectionColumn={onConnectionColumn}
        />
        {/* Stacked under the properties in a right-hand dock, at a
        fixed height, so there is no width to resize there. */}
        {problemsShown && dockPosition === 'bottom' && (
          <ProblemsSplitter bodyRef={dockBodyRef} problemsId={problemsId} />
        )}
        {/* #1393 — the validation list, moved here from above the
        canvas, where it grew by one line per issue on every
        keystroke. Plain text: the header above announces.
        #1694 OR42 — `hidden` (so it takes no width) unless it is
        open and lists something; MOUNTED either way, so the
        header's `aria-controls` always names an element. */}
        <section
          id={problemsId}
          className="problems-panel"
          aria-label="Problems"
          hidden={!problemsShown}
        >
          {issues.length > 0 && (
            <div className="badge-list">
              {/* #444: this used to say "you can still save … a run will refuse an
                  invalid graph". Both halves were wrong — nothing refused a save,
                  and no run refused the doc either. The server now refuses it on
                  save, so the copy states what actually happens, and no more: the
                  graph on screen is an editable draft, so anything about immutable
                  stored versions would just read as "yours is unfixable". */}
              <strong>{issues.length} validation issue(s)</strong> — fix these to save.
              <ul>
                {issues.map((msg, i) => (
                  // Indexed, because the messages are NOT unique: three params sharing
                  // a name emit the identical duplicate-name string twice, and a bare
                  // `key={msg}` makes that a React duplicate-key warning — which the
                  // e2e console guard treats as a failure.
                  <li key={`${String(i)}-${msg}`}>{msg}</li>
                ))}
              </ul>
            </div>
          )}
          {/* #1669 — these save; they say what fails at run. */}
          {warnings.length > 0 && (
            <div className="badge-list badge-list--warning">
              <strong>{warningCountLabel(warnings.length)}</strong> — these save, but fail or skip
              at run.
              <ul>
                {warnings.map((msg, i) => (
                  <li key={`${String(i)}-${msg}`}>{msg}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** #1395 OR4 — the editor run's drawer for the ONE selected activity, if any. */
function SelectedRunDrawer({ store }: { store: ReturnType<typeof createCanvasStore> }) {
  const selected = singleSelection(useStore(store, (s) => s.selected));
  const nodeId = selected?.kind === 'node' ? selected.id : null;
  const type = useStore(store, (s) =>
    nodeId === null ? null : (s.nodes.find((n) => n.id === nodeId)?.type ?? null),
  );
  // Keyed so a Close lasts only while the same node of the same run is selected.
  const runId = useContext(EditorRunContext)?.runId ?? '';
  return <EditorRunDrawer key={`${runId}:${nodeId ?? ''}`} nodeId={nodeId} type={type} />;
}
