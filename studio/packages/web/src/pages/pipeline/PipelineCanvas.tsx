import { CANVAS_NOTICE_MS } from './canvasNotice';
import { PropertyDock } from './PropertyDock';
import { ArchivedNotice, SaveConflictNotice } from './EditorNotices';
import { EditorMoreMenu } from './EditorMoreMenu';
import { EditorTriggerMenu } from './EditorTriggerMenu';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useStore } from 'zustand';
import { ReactFlowProvider } from '@xyflow/react';
import { ArrowRedoRegular, ArrowUndoRegular, BracesRegular } from '@fluentui/react-icons';
import { useNavigate } from 'react-router';
import { useLatestSearchParams } from '../../lib/useLatestSearchParams';
import { readOpenVersion, withOpenVersion } from '../author/pipelinePath';
import { ZodError } from 'zod';
import { triggersPath } from '../triggers/triggersPath';
import { serverOnlyIssues, validationAnnouncement } from './validateDraft';
import { useElementSize } from './useElementSize';
import {
  type ActivePipelineVersion,
  type ConnectionPublic,
  type Dataset,
  type Pipeline,
  type PipelineVersion,
  type PipelineVersionHistoryItem,
  type WorkspaceGitStatus,
  type WorkspaceGitPullRequestReading,
} from '@autonomy-studio/shared';
import {
  clipboardCommandFor,
  arrangeDisabledReason,
  historyCommandFor,
  isDeleteKeystroke,
  isModalDialogOpen,
  redoDisabledReason,
  undoDisabledReason,
} from './undoRedo';
import { arrangeMoves, type MeasuredSizes } from './autoLayout';
import { messageOf } from '../../api/client';
import {
  archiveConfirmMessage,
  archivePipeline,
  createPipelineVersion,
  duplicatePipeline,
  getPipeline,
  getPipelineVersion,
  latestVersion,
  listPipelineVersions,
  publishPipeline,
  restorePipeline,
  validatePipelineDraft,
} from '../../api/pipelines';
import { downloadPipelineExport } from '../../api/pipelineExport';
import { PipelineCodeColumn } from './PipelineCodeColumn';
import { PipelineCompareColumn } from './PipelineCompareColumn';
import { listConnections } from '../../api/connections';
import { takeCanvasReads } from './canvasPrefetch';
import { listDatasets } from '../../api/datasets';
import { listGlobalParams, toGlobalReads } from '../../api/globalParams';
import { getWorkspaceSettings } from '../../api/workspaceSettings';
import { useGuardedLoad } from '../../hooks/useGuardedLoad';
import { useRefreshOnFocus } from '../../hooks/useRefreshOnFocus';
import { ConnectionColumn } from './ConnectionColumn';
import type { ConnectionColumnRequest } from './connectionColumnRequest';
import { ActivityToolbox } from './ActivityToolbox';
import { createCanvasStore, type CanvasState } from './canvasStore';
import { issuesBySubject, readableIssue, sameAttribution } from './containerRules';
import { nameIssues, propertyIssues } from './paramRules';
import { isUnhandledEscape } from '../../lib/escape';
import { runCanvasCommand, type CanvasCommand } from './canvasCommands';
import {
  descriptionIssues,
  writeAccessWarnings,
  userPropertiesIssues,
  policyIssues,
  saveDisabledReason,
  toVersionBody,
  validateCanvas,
} from './canvasDoc';
import { SubjectIssuesContext } from './issueContext';
import { FlowCanvas } from './FlowCanvas';
import { RunCanvas } from '../runs/RunCanvas';
import { VersionHistoryPanel, VersionPreviewBar } from './VersionHistoryPanel';
import { PipelineTriggersColumn } from './PipelineTriggersColumn';
import { newTriggerBinding, newTriggerReason } from './triggerColumnRules';
import {
  activeVersionLabel,
  describePublishRefusal,
  describeRestoreConflict,
  docUnchanged,
  type DocSnapshot,
  followsUrlVersion,
  historyEntries,
  initialPreview,
  isPublishRefused,
  isStaleWrite,
  publishConfirmMessage,
  publishOutcomeMessage,
  publishRefusal,
  restoreBodyFrom,
  restoreConfirmMessage,
  restoreRefusal,
  mergeVersionLists,
  contiguousVersionCeiling,
  type ActiveVersionState,
  selectionIn,
  versionSummaryOf,
} from './versionHistory';
import { useVersionDocs } from './useVersionDocs';
import { VersionDocPending } from './VersionDocPending';
import { useTransientNotice } from './useTransientNotice';
import { EditorStatusStrip } from './EditorStatusStrip';
import { DockSplitter } from './DockSplitter';
import { TOOLBOX_WIDTH_VAR, ToolboxSplitter } from './ToolboxSplitter';
import { pipelinesStore } from '../../stores/pipelinesStore';
import { TOOLBOX_RAIL_WIDTH, uiStore } from '../../stores/uiStore';
import { DebugRunPanel, RunNowPanel } from './RunNowPanel';
import { EditorRunProvider } from './editorRun';
import type { EditorRun } from './editorRunContext';
import { runDetailPath } from '../runs/runPath';
import {
  DEBUG_TITLE,
  VALIDATE_TITLE,
  debugDisabledReason,
  validateDisabledReason,
  debugStartedText,
  runDisabledReason,
} from './runNowRules';
import { useShellUnsaved } from '../../shell/shellLabel';
import { useUnsavedChangesGuard } from '../../lib/form/useUnsavedChangesGuard';
import { leavesPath } from '../../lib/form/leavesPath';
import { UnsavedChangesPrompt } from '../../lib/form/UnsavedChangesPrompt';
import { claimTicket, readPublishState, takeTicket, type ReadSequence } from './publishState';
import { readWorkspaceGitPullRequest } from '../../api/workspaceGit';
import { useWorkspaceGitSync } from '../../hooks/useWorkspaceGitSync';
import { EditorStateBadge } from './EditorStateBadge';
import { canvasVersion, editingState, gitState, liveState } from './editorState';
import { useConfirm } from '../../lib/confirm/useConfirm';
import { useDisplayTimeZone } from '../../lib/useDisplayTimeZone';
import { PageHeader } from '../../lib/PageHeader';

interface PipelineCanvasProps {
  pipelineId: string;
  pipelineName: string;
  /**
   * #907 — is this pipeline ARCHIVED? An archived pipeline refuses every save
   * (the server 409s), so the canvas says so BEFORE the operator types rather
   * than only when their first Save bounces. The flag is the route's, because
   * the route is what fetched the pipeline.
   */
  archived: boolean;
  /** Called after a successful unarchive, so the route's copy stops saying archived. */
  onUnarchived: () => void;
  /**
   * #1484 OR35 — the saved version a link asked to open (`?version=N`), shown
   * as a read-only preview once the versions load (`initialPreview`). Read at
   * mount only: the route keeps this canvas mounted when only the query
   * changes, and a later change must not throw the editor's work away.
   */
  openVersion?: number;
  /**
   * #1541 — the node a link asked to see selected in `openVersion` (`&node=`),
   * read at mount with it: selected in the editor when that version is the
   * latest, and marked on its read-only preview otherwise — for as long as that
   * version is the one previewed.
   */
  openNode?: string;
  /**
   * #1397 — called with the pipeline the archive returned, so the route's copy
   * says archived (and the banner appears). The ROW, not a flag: the archive
   * drops the pipeline from the side pane's list, which is where the heading's
   * live name came from, so the route needs the current name in hand.
   */
  onArchived: (pipeline: Pipeline) => void;
  /* #1397 — no `backTo` any more: the editor's "Back to pipelines" duplicated
     the breadcrumb's Pipelines crumb, which is the same anchor (#1242) one
     line above it. */
}

/** The doc slices `docUnchanged` compares — picked, so a held snapshot keeps
 * no undo history alive. */
function docOf(s: CanvasState): DocSnapshot {
  return {
    nodes: s.nodes,
    edges: s.edges,
    containers: s.containers,
    params: s.params,
    outputs: s.outputs,
    variables: s.variables,
    description: s.description,
    annotations: s.annotations,
  };
}

/**
 * The working graph as Debug and Validate send it: the SAME body a save sends.
 * Its `basedOnVersionId` is a save's CAS basis and means nothing to either —
 * they overwrite nothing — so `PipelineDraftBodySchema` strips it.
 */
function draftBody(s: CanvasState) {
  return toVersionBody(
    s.nodes,
    s.edges,
    s.containers,
    s.params,
    s.outputs,
    s.variables,
    s.description,
    s.annotations,
    null,
  );
}

/**
 * The authoring canvas for one pipeline: loads the latest immutable version
 * into a working store, renders the React Flow editor with a palette and a
 * property panel, and saves the working graph as a NEW immutable version.
 */
export function PipelineCanvas({
  pipelineId,
  pipelineName,
  archived,
  onUnarchived,
  onArchived,
  openVersion,
  openNode,
}: PipelineCanvasProps) {
  const displayZone = useDisplayTimeZone();
  const [requestedVersion] = useState(openVersion);
  const [requestedNode] = useState(openNode);
  const store = useState(() => createCanvasStore())[0];
  const [connections, setConnections] = useState<ConnectionPublic[]>([]);
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  /* #852 — the property dock can be folded away to give the canvas the height.
     #1475 — that, its height and the Problems toggle are per-viewer
     preferences that survive a reload (`uiStore`). */
  const dockOpen = useStore(uiStore, (s) => s.dockOpen);
  const setDockOpen = useStore(uiStore, (s) => s.setDockOpen);
  /* #1475 OR27 — bottom or right, per viewer. A FOLDED dock is the header bar
     under the canvas in both, so it never costs the canvas any width. */
  const dockPosition = useStore(uiStore, (s) => s.dockPosition);
  const dockRight = dockOpen && dockPosition === 'right';
  /* #1477 OR29 — the dock expanded into a full-height drawer over the canvas,
     for long forms. A moment's mode, not a preference: a reload docks it. Only
     an open dock expands, and folding it ends the mode. */
  const [dockExpanded, setDockExpanded] = useState(false);
  // However the dock is folded, unfolding docks it rather than re-expanding.
  if (dockExpanded && !dockOpen) setDockExpanded(false);
  const dockId = useId();
  const canvasMainRef = useRef<HTMLDivElement>(null);
  /* #1475 — the toolbox's width and fold, per viewer. Written onto the grid on
     every render, so a reload paints the operator's width first time. */
  const toolboxWidth = useStore(uiStore, (s) => s.toolboxWidth);
  const toolboxRail = useStore(uiStore, (s) => s.toolboxCollapsed);
  const toolboxId = useId();
  const canvasGridRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  /* #1694 OR42 — the Problems column beside the properties claims width only
     while it lists something AND the operator asked to see it: the header's
     Problems button or Validate opens it. It never opens by itself, so an issue
     arriving mid-edit narrows nothing (#1393 OR2), and it closes when the last
     problem goes, so an empty column never takes the form's width. Per session,
     not a stored preference: a stored "open" would show the column on the first
     issue of the next session, which is the shift #1393 forbids. */
  const [problemsOpen, setProblemsOpen] = useState(false);
  const unsavedId = useId();
  const saveReasonId = useId();
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  // #1395 OR4 — the Run form's open state, and the last run it started. Its
  // notice links to the run page, and stays until the next press of Run — the
  // save line's rule — so the link is there for as long as it is wanted.
  //
  // #1502 — the form holds the version it was OPENED for, not the live head: a
  // focus re-read can move the head while it is open, and following it would
  // remount the form (it is keyed by version), dropping what was typed, and run
  // a version the form never named.
  const [runFor, setRunFor] = useState<PipelineVersion | null>(null);
  const runOpen = runFor !== null;
  // #1395 slice 3 — the Debug form's. Opening one form closes the other: both
  // hang from the same anchor over the canvas.
  const [debugOpen, setDebugOpen] = useState(false);
  // #1476 OR28 — the last Validate's server-only findings, with the draft they
  // describe (see `sameDraft`).
  const [serverCheck, setServerCheck] = useState<{
    doc: DocSnapshot;
    raw: string[];
  } | null>(null);
  const [validating, setValidating] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [runStarted, setRunStarted] = useState<{ text: string; runId: string } | null>(null);
  /* #1395 OR4 — the run drawn over the canvas. Held apart from `runStarted`,
     which pressing Run clears to open the form: the overlay stays until the
     next run actually STARTS, so a finished run's outcome is still on the cards
     while the next one's params are being typed. */
  const [editorRun, setEditorRun] = useState<EditorRun | null>(null);
  /* U21 — the clipboard's own line, not `saveMsg`: a copy is not a save
     outcome, and folding them would let a paste erase the sentence that
     says whether the last save landed.

     TRANSIENT, because nothing else on this canvas has any business clearing
     it. `saveMsg` is wiped by the next save attempt; a copy has no successor
     act, so an un-expiring line would sit under unrelated later work still
     claiming to describe it. */
  const [canvasMsg, showCanvasMsg] = useTransientNotice(CANVAS_NOTICE_MS);
  /* U9 — bumped by Arrange to ask the canvas to fit what it just laid out. See
     `FlowCanvas`'s `fitSignal` prop for why it is a counter. */
  const [fitSignal, setFitSignal] = useState(0);
  /* #1005 — the sizes React Flow has measured, filled in by `FlowCanvas` and
     read by Arrange. A ref, not state: nothing here RENDERS from it, and making
     a measurement re-render this component would feed the tree being measured.
     Initialised empty rather than null so every read is total — an empty map is
     honestly "nothing measured yet", which the layout already handles. */
  const measuredSizesRef = useRef<MeasuredSizes>(new Map());
  // #907 — the unarchive request's own in-flight + failure state. Kept apart
  // from `saveMsg` because that is a SAVE outcome and gets clobbered by the
  // next save; this one is about whether the pipeline can be saved at all.
  const [unarchiving, setUnarchiving] = useState(false);
  const [unarchiveError, setUnarchiveError] = useState<string | null>(null);
  // #1397 — the ⋯ menu's Export/Archive outcome. Its own line, not `saveMsg`,
  // which describes the last SAVE and is wiped by the next one.
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);

  /**
   * #907 — bring the pipeline back to an editable state.
   *
   * "Unarchive", never "restore", even though the route is `POST
   * /api/pipelines/:id/restore`: on THIS screen "restore" already means
   * restoring an old VERSION into the working graph (#903, `onRestore` below),
   * and one screen cannot use one word for two different acts.
   *
   * Leaves the working graph alone. Un-archiving is a fact about the PIPELINE,
   * not about the doc being edited — reloading the canvas here would discard
   * edits the operator made while archived, which is precisely the work this
   * banner exists to stop them losing.
   */
  const onUnarchive = useCallback(async () => {
    setUnarchiving(true);
    setUnarchiveError(null);
    try {
      await restorePipeline(pipelineId);
      onUnarchived();
    } catch (err: unknown) {
      setUnarchiveError(messageOf(err));
    } finally {
      setUnarchiving(false);
    }
  }, [pipelineId, onUnarchived]);
  // #903 — the versions the initial load already fetched. Before this ticket
  // they were reduced to `latestVersion` and thrown away; the history is that
  // same array, kept. #1410 OR19 — as summaries: a version's doc is read when
  // it is opened (`useVersionDocs` below).
  const [versions, setVersions] = useState<PipelineVersionHistoryItem[]>([]);
  /** The version NUMBER being previewed read-only, or `null` while editing. */
  const [previewing, setPreviewingState] = useState<number | null>(null);
  /** #1573 OR38 S2 — two versions compared from the history, and where focus goes back to. */
  const [compare, setCompare] = useState<{
    older: number;
    newer: number;
    returnFocus: () => void;
  } | null>(null);
  // #1410 OR19 — the docs this page reads: the head's (Run starts it), the
  // previewed version's and the two compared. Each is read once and kept.
  const headNumber = useMemo(() => latestVersion(versions)?.version ?? null, [versions]);
  const compareOlderNumber = compare?.older ?? null;
  const compareNewerNumber = compare?.newer ?? null;
  const wantedDocs = useMemo(
    () =>
      [headNumber, previewing, compareOlderNumber, compareNewerNumber].filter(
        (n): n is number => n !== null,
      ),
    [headNumber, previewing, compareOlderNumber, compareNewerNumber],
  );
  const {
    docOf: versionDocOf,
    put: putVersionDoc,
    retry: retryVersionDoc,
  } = useVersionDocs(pipelineId, wantedDocs);
  // #1475 OR27 — a per-viewer preference, like the dock's fold.
  const historyOpen = useStore(uiStore, (s) => s.historyOpen);
  // #1573 OR38 — the Code view column: the draft as JSON. An errand, not a
  // layout preference, so not remembered.
  const [codeOpen, setCodeOpen] = useState(false);
  const codeButtonRef = useRef<HTMLButtonElement>(null);
  /**
   * #1476 OR28 — the Triggers column: `null` closed, else open, with
   * `newRequest` bumped by each Trigger ▾ → New trigger… (0 = opened on the
   * list). Not remembered: it is an errand, not a layout preference.
   */
  const [triggersColumn, setTriggersColumn] = useState<{ newRequest: number } | null>(null);
  const triggerButtonRef = useRef<HTMLButtonElement>(null);
  /** #1477 slice 5 — an activity's ＋ New or Edit connection, open in a side
   * column; `seq` remounts the column for each new ask. */
  const [connectionColumn, setConnectionColumn] = useState<{
    request: ConnectionColumnRequest;
    seq: number;
  } | null>(null);
  const connectionColumnOpenerRef = useRef<HTMLElement | null>(null);
  const setHistoryOpen = useStore(uiStore, (s) => s.setHistoryOpen);
  /*
   * #1521 — the previewed version lives in the URL too (`?version=N`), so a
   * reload reopens what is on screen and Back/Forward between two versions
   * moves the view. Written with `replace`, because a preview is a view of this
   * page rather than a place of its own. The canvas stays mounted throughout,
   * so the draft is never thrown away. `urlSynced` is the version this page last
   * wrote or followed: a URL change it did not make is one to follow.
   */
  /* `setUrlParams` and `urlNow` are stable, so the writer below is ONE function
     for the page's life: the load effect calls it, and a re-run of that effect
     reloads the head over the draft. Both read the URL as last WRITTEN, not as
     last rendered (#1579, #1581): leaving a preview before the router re-renders
     must not keep `?version=N` for the follower below to reopen. */
  const [urlParams, setUrlParams, urlNow] = useLatestSearchParams();
  const urlVersion = readOpenVersion(urlParams);
  const urlSynced = useRef(requestedVersion);
  const setPreviewing = useCallback(
    (version: number | null) => {
      setPreviewingState(version);
      urlSynced.current = version ?? undefined;
      // The link's node, while the version it named is the one shown.
      const node = version !== null && version === requestedVersion ? requestedNode : undefined;
      setUrlParams((prev) => withOpenVersion(prev, version, node), { replace: true });
    },
    [requestedVersion, requestedNode, setUrlParams],
  );
  const [restoring, setRestoring] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  /**
   * #979 — the publish state: the active pointer, and whether a repo is
   * connected at all. Both start `undefined` and STAY `undefined` if the read
   * fails, which is what stops a publish from being attempted on a guess — see
   * `ActiveVersionState`. They are one piece of state because they are read
   * together and are meaningless apart.
   */
  const [active, setActive] = useState<ActiveVersionState>(undefined);
  /**
   * #1476 OR28 — the repo itself, `null` when none is connected; whether one is
   * connected is derived from it so the two cannot disagree.
   */
  const [git, setGit] = useState<WorkspaceGitStatus | null | undefined>(undefined);
  const gitConnected = git === undefined ? undefined : git !== null;
  /**
   * #1502 — the publish state is read on open, on focus, and after a refused
   * publish, and is written by a publish. Every read and write takes the next
   * number from `issued`; a read's answer applies only if it is newer than the
   * last thing applied (`applied`), and applying records it. So a slow read
   * cannot put back a pointer a later read or a publish has already set, while
   * a read that FAILED claims nothing and voids nothing — an older read still in
   * flight is then still the newest answer, and lands.
   */
  const publishSeq = useRef<ReadSequence>({ issued: 0, applied: 0 });
  const [publishing, setPublishing] = useState(false);
  /**
   * #904 — the head this canvas was refused against, or `null` when there is no
   * conflict outstanding.
   *
   * Its own state and not `saveMsg`, which is a bare string with nowhere to put
   * an action. A conflict is the one save outcome the operator must DECIDE
   * about — look at the version that landed, or advance past it — so it needs
   * to carry the version those two buttons act on.
   */
  const [conflict, setConflict] = useState<PipelineVersionHistoryItem | null>(null);
  /**
   * While a version write is in flight, EVERY route in or out of the preview is
   * inert.
   *
   * Not politeness — a restore rebases the canvas onto the version it mints,
   * and it is only safe to do that into an editor that is not there. Leaving
   * the preview remounts the editor, and an operator who then types has work
   * that the arriving response would overwrite. There are three such routes
   * (this preview's own "Back to editing", the ⋯ menu's "Hide version history",
   * and a version row), so the lock is named once and applied to all three rather
   * than remembered at each.
   *
   * #904 — `saving` joins `restoring`, and it is the same argument run the
   * other way: a SAVE writes the working graph, so ENTERING a preview while one
   * is in flight would land "Saved vN" and a full rebase underneath a read-only
   * view of a different version. The property both halves hold is that the
   * canvas the operator can see is the canvas the in-flight write is about.
   */
  const previewLocked = restoring || saving;
  /*
   * #1521 — follow a `?version` this page did not write (Back/Forward, or a link
   * to another version of this pipeline), as a link opens one: the latest or an
   * unknown version is the editor. While a save or restore holds the preview,
   * the URL is put back instead, as every other route into the preview is held.
   * A render the page has since written over is not followed (#1589).
   */
  const followUrlVersion = useEffectEvent((version: number | undefined) => {
    const standing = readOpenVersion(urlNow());
    if (!ready || !followsUrlVersion({ rendered: version, synced: urlSynced.current, standing })) {
      return;
    }
    setPreviewing(previewLocked ? previewing : initialPreview(version, versions));
  });
  useEffect(() => {
    followUrlVersion(urlVersion);
  }, [urlVersion, ready]);
  /**
   * Close the version-history column — from the ⋯ menu or its own Close
   * button. Closing also leaves any preview it opened, which would otherwise
   * be stranded with no list to leave it from. Both setters at the TOP LEVEL:
   * an impure updater is double-invoked by StrictMode.
   */
  const closeHistory = () => {
    setPreviewing(null);
    setHistoryOpen(false);
  };
  /**
   * Why the ⋯ menu's version-history item is dead, or `null` while it is live.
   *
   * Named rather than inlined because it has TWO causes and a nested ternary in
   * the attribute reads as one. `!ready` is checked first to match the
   * `disabled` expression beside it: during the initial load nothing has been
   * restored yet, so "restoring" would be the wrong sentence even if both were
   * somehow true.
   */
  /**
   * U17 — the undo/redo control state, and the shortcut that drives the same
   * two actions.
   *
   * The stack DEPTHS are selected as booleans, not as arrays: a selector
   * returning `s.past` would re-render this component on every recorded edit,
   * where what it actually draws is only whether the button is live.
   */
  const canUndo = useStore(store, (s) => s.past.length > 0);
  const canRedo = useStore(store, (s) => s.future.length > 0);
  const undoReason = undoDisabledReason({ available: canUndo, previewing, busy: previewLocked });
  const redoReason = redoDisabledReason({ available: canRedo, previewing, busy: previewLocked });

  /**
   * U9 — re-lay-out the working graph (#1004).
   *
   * Read through `store.getState()` rather than the rendered `nodes`, for the
   * reason Undo and Redo do: the handler must act on the graph as it is at the
   * moment of the click, not as it was when this render was produced.
   *
   * The no-op case is REPORTED rather than left silent. `moveNodes` drops moves
   * that change nothing and records no history entry when none are real, so an
   * already-arranged graph would otherwise make the button look broken —
   * indistinguishable, from the operator's side, from one that failed.
   * `arrangeMoves` owns that distinction (and is where it is tested);
   * `moveNodes` still applies its own filter, so the two cannot disagree.
   *
   * It marks the document DIRTY, and that is intended. A position is real
   * persisted doc state — the same class of write as an undo of a move or a
   * version restore — so a re-layout that left `dirty` alone would be silently
   * discarded the moment the operator navigated away, having shown them a
   * readable graph it never meant to keep. The cost is that Arrange obliges a
   * Save to persist; Undo is right there if that is not wanted.
   */
  const onArrange = useCallback(() => {
    const state = store.getState();
    const changed = arrangeMoves(
      state.nodes,
      state.edges,
      state.containers,
      measuredSizesRef.current,
    );
    if (changed.length === 0) {
      showCanvasMsg('Already arranged — nothing moved.');
      return;
    }
    state.moveNodes(changed);
    setFitSignal((n) => n + 1);
    showCanvasMsg(
      `Arranged ${changed.length} ${changed.length === 1 ? 'activity' : 'activities'}.`,
    );
  }, [showCanvasMsg, store]);

  const dirty = useStore(store, (s) => s.dirty);
  // #1393 — and the tab title carries it, for the operator who tabs away.
  //
  // #1476 — the Triggers column's open form is a second draft on this page, so
  // the title and the leave guard below count it too.
  const [triggerFormDirty, setTriggerFormDirty] = useState(false);
  // #1477 slice 5 — and so is the connection column's (New or Edit).
  const [connectionFormDirty, setConnectionFormDirty] = useState(false);
  useShellUnsaved(dirty || triggerFormDirty || connectionFormDirty);
  // #1396 — the draft lives in this mount's store, so leaving the editor's path
  // (Back, another pipeline in the tree, Open run) throws it away. Hold that at
  // the shared prompt. A same-path change keeps this instance, and the draft.
  //
  // #1476 — the Triggers column's form holds no route of its own (the router
  // consults one blocker), so it is folded in here: one prompt for either.
  const leaveGuard = useUnsavedChangesGuard(dirty || triggerFormDirty || connectionFormDirty, {
    holdRoute: leavesPath,
  });
  // The prompt takes focus while it asks and, on Keep, hands it back to wherever
  // the operator was: a field, a node, the tree link they clicked. Not on
  // Discard: the editor is on its way out, and focusing into it would only
  // fire handlers on a page being torn down.
  const leaveKeepRef = useRef<HTMLButtonElement>(null);
  const leaveReturnFocus = useRef<Element | null>(null);
  const leavePrompt = {
    ...leaveGuard,
    discard: () => {
      leaveReturnFocus.current = null;
      leaveGuard.discard();
    },
  };
  useEffect(() => {
    if (leaveGuard.confirming) {
      leaveReturnFocus.current = document.activeElement;
      leaveKeepRef.current?.focus();
      return;
    }
    const back = leaveReturnFocus.current;
    leaveReturnFocus.current = null;
    if (back instanceof HTMLElement && back.isConnected) back.focus();
  }, [leaveGuard.confirming]);

  /**
   * ⌘Z / ⇧⌘Z on the document, gated by the same two reasons the buttons are.
   *
   * On the DOCUMENT rather than on a wrapper div, because the shortcut has to
   * work wherever the operator's focus happens to be on this page — the canvas
   * pane, the property panel, a toolbox item — and a keydown handler on a
   * container only sees what is focused inside it. `historyCommandFor` is what
   * keeps that reach safe: it declines every keystroke aimed at a text-entry
   * control, where ⌘Z means the browser's own text undo.
   *
   * `preventDefault` only for a keystroke actually taken, so a refused one still
   * does whatever it would have done.
   */
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      /* #1396 — while the leave prompt asks, no shortcut edits the graph it is
         asking about. Checked here rather than by stopping keys at the prompt,
         because the prompt is not modal: focus can be anywhere on the page. */
      if (leaveGuard.confirming) return;
      /* #1397 — nor while a modal dialog asks (`isModalDialogOpen`): a container
         delete, an Archive, a membership move. Unlike `window.confirm` the
         in-app dialog lets keys bubble here. */
      if (isModalDialogOpen()) return;
      /* #1477 — nor from inside an open menu (the canvas context menu, Trigger
         ▾): its items name a selection, and a ⌫ or ⌘X there would change that
         selection under a menu still offering to act on it. */
      if (e.target instanceof Element && e.target.closest('[role="menu"]')) return;
      /* U21 — Backspace/Delete, taken off React Flow (`deleteKeyCode={null}`)
         so the whole gesture is ONE undo entry. Read on the same document
         listener and behind the same text-entry guard as the history keys.
         #1397 — and locked out as the clipboard keys are: behind a preview the
         editor is unmounted but its selection is not (the restore dialog no
         longer swallows the key as `window.confirm` did), and a save or restore
         in flight would land over the deletion.
         U21 — ⌘C/⌘X/⌘V/⌘D, same document listener and same text-entry guard.
         Gated on the preview for the reason Save is: a preview REPLACES the
         editor, so a paste there would edit a working graph the operator cannot
         see. #1477 — what each one does lives in `runCanvasCommand`, which the
         canvas context menu runs too. */
      const cmd = isDeleteKeystroke(e) ? 'delete' : clipboardCommandFor(e);
      if (cmd !== null) {
        if (previewing !== null || previewLocked) return;
        const result = runCanvasCommand(store, pipelineId, cmd);
        if (!result.taken) return;
        e.preventDefault();
        if (result.notice !== null) showCanvasMsg(result.notice);
        return;
      }
      const command = historyCommandFor(e);
      if (command === null) return;
      const reason = command === 'undo' ? undoReason : redoReason;
      if (reason !== null) return;
      e.preventDefault();
      if (command === 'undo') store.getState().undo();
      else store.getState().redo();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
    // `showCanvasMsg` is stable (the notice window is a module constant), so
    // listing it does not re-bind the keydown listener on every render.
  }, [
    store,
    undoReason,
    redoReason,
    pipelineId,
    previewing,
    previewLocked,
    showCanvasMsg,
    leaveGuard.confirming,
  ]);

  const historyDisabledReason = !ready
    ? 'Loading this pipeline’s versions…'
    : restoring
      ? 'Restoring — wait for it to finish.'
      : saving
        ? 'Saving — wait for it to finish.'
        : null;

  /* #1477 OR29 — the canvas context menu's items, refused for the reasons the
     same keystrokes are (the document handler above): a save or restore in
     flight, and the leave prompt, which is not modal, so the canvas is still
     reachable while it asks. A preview unmounts the canvas, menu and all. */
  const canvasCommandReason = leaveGuard.confirming
    ? 'Answer the unsaved-changes prompt first.'
    : historyDisabledReason;
  const onCanvasCommand = useCallback(
    (cmd: CanvasCommand) => {
      const result = runCanvasCommand(store, pipelineId, cmd);
      if (result.taken && result.notice !== null) showCanvasMsg(result.notice);
    },
    [store, pipelineId, showCanvasMsg],
  );

  // Initial load: the promise-callback form keeps setState off the synchronous
  // effect body (React's `set-state-in-effect` guidance). The parent keys this
  // component by pipeline id, so a different pipeline remounts it fresh — no
  // in-place pipelineId change to reset for.
  useEffect(() => {
    const ctrl = new AbortController();
    // #1139 — datasets join the `Promise.all` rather than taking the publish
    // state's decorate-and-degrade path below, because they are load-bearing for
    // AUTHORING: they populate a `copy` node's source/sink pickers, and a picker
    // that renders empty because its fetch failed is indistinguishable from a
    // workspace with no datasets. An author who read it that way would conclude
    // there is nothing to bind. Failing the page loudly is the honest outcome.
    //
    // #844 GL3 — the workspace's global parameters join it for the same reason:
    // without them every `${global.x}` would badge unknown, and any badge blocks
    // Save, so a canvas that could not read them could not save a pipeline that
    // uses one.
    //
    // #1410 OR19 — the versions arrive as summaries, so the head's doc, which the
    // canvas opens on, is read by its number once the list names it.
    const headDocOf = async (list: PipelineVersionHistoryItem[]) => {
      const latest = latestVersion(list);
      return latest === null ? null : getPipelineVersion(pipelineId, latest.version, ctrl.signal);
    };
    // #720 — the route started these two reads beside its own `getPipeline`;
    // adopt them rather than start a second round trip behind it. They are not
    // tied to this effect's signal, so a late answer is dropped below.
    const prefetched = takeCanvasReads(pipelineId);
    Promise.all([
      (prefetched?.versions ?? listPipelineVersions(pipelineId, ctrl.signal)).then(
        async (list) => [list, await headDocOf(list)] as const,
      ),
      prefetched?.connections ?? listConnections(ctrl.signal),
      listDatasets(ctrl.signal),
      listGlobalParams(ctrl.signal),
    ])
      .then(([[loadedVersions, head], conns, sets, globals]) => {
        if (ctrl.signal.aborted) return;
        store.getState().setGlobals(toGlobalReads(globals));
        store.getState().loadVersion(head);
        if (head !== null) putVersionDoc(head);
        setVersions(loadedVersions);
        /* #1521 — the URL as it stands, not as it was at mount: a Back or a
           link while the versions loaded is the one to open. */
        const asked = readOpenVersion(urlNow());
        const preview = initialPreview(asked, loadedVersions);
        setPreviewing(preview);
        /* #1541 — a link that asked for the LATEST version opens the editor,
           whose graph is that version, so the node it named is selected there.
           An older version's preview marks it instead (`RunCanvas`). */
        if (preview === null && head !== null && head.version === requestedVersion) {
          const sel = selectionIn(head, requestedNode);
          if (sel !== null) store.getState().select(sel);
        }
        setConnections(conns);
        setDatasets(sets);
        setReady(true);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, [pipelineId, store, requestedVersion, requestedNode, setPreviewing, urlNow, putVersionDoc]);

  /**
   * #844 GL3 (spec GL-D8) — the globals change in ANOTHER page (Manage → Global
   * parameters), so the canvas re-reads them when the window regains focus, and
   * after a save the server refused (its gate reads the live list, which may be
   * newer than ours). Latest-wins, so a slow older answer cannot overwrite a
   * newer one. A failed re-read keeps the last list: the server's gate is the
   * authority either way, and a Save it would refuse still says why.
   */
  const guardedLoad = useGuardedLoad();
  const refreshGlobals = useCallback(
    () =>
      guardedLoad(listGlobalParams, {
        onData: (globals) => store.getState().setGlobals(toGlobalReads(globals)),
        onError: () => {},
      }),
    [guardedLoad, store],
  );
  /**
   * #1600 OR41 C0f — the workspace's default Timeout for a new activity, read
   * apart from the load above because it is not load-bearing: if it fails, an
   * activity is created with no timeout, as before C0f, and the canvas still
   * opens. Re-read on focus, since it is changed on the Settings page.
   */
  const guardedSettingsLoad = useGuardedLoad();
  const refreshWorkspaceSettings = useCallback(
    () =>
      guardedSettingsLoad(getWorkspaceSettings, {
        onData: ({ settings }) =>
          store.getState().setNewActivityTimeoutSeconds(settings.defaultActivityTimeoutSeconds),
        onError: () => {},
      }),
    [guardedSettingsLoad, store],
  );
  useEffect(() => {
    void refreshWorkspaceSettings();
  }, [refreshWorkspaceSettings]);
  /**
   * #979 — the publish state, read SEPARATELY from the load above and never
   * folded into its `Promise.all`.
   *
   * That effect routes any rejection to `setLoadError`, which replaces the whole
   * page with an error. Its two reads are load-bearing for authoring; these two
   * are not — they decorate one panel. A workspace whose git read fails must
   * still open its canvas, so a failure here degrades to `undefined` (publish
   * held back, nothing claimed) rather than taking the editor down with it.
   */
  useEffect(() => {
    const ctrl = new AbortController();
    const ticket = takeTicket(publishSeq.current);
    readPublishState(pipelineId, ctrl.signal)
      .then((s) => {
        if (!claimTicket(publishSeq.current, ticket)) return;
        setActive(s.active);
        setGit(s.git);
      })
      .catch(() => {
        if (ctrl.signal.aborted || !claimTicket(publishSeq.current, ticket)) return;
        // Back to unread, not to a default. A failed read that left a STALE
        // pointer on screen would be worse than one showing none: the CAS would
        // then be sent an expectation nothing currently supports.
        setActive(undefined);
        setGit(undefined);
      });
    return () => ctrl.abort();
  }, [pipelineId]);

  /**
   * #1502 — the version list and the publish state are re-read when the window
   * regains focus, beside the globals above. Another tab, another operator or
   * the build loop can save or publish while this editor sits idle, and without
   * this the badge and the history's `latest`/`active` tags kept naming what was
   * true when the page opened.
   *
   * No write is decided by these reads alone: a save's basis is `loaded`, which
   * neither touches, and a restore or publish carries a CAS the server checks,
   * built from what the operator was looking at when they clicked. These reads
   * make the page TELL the truth sooner; the server keeps it honest.
   *
   * ONE read of both, applied together, so the history and the badge cannot
   * disagree — a pointer newer than the list would flash "Live: not listed
   * yet". The versions MERGE into the list (`mergeVersionLists`) rather than
   * replace it, so a read racing this page's own save cannot drop the version
   * it just minted.
   *
   * #1507 — and it asks only for what is NEW: the versions after the highest
   * number up to which the list on screen is complete
   * (`contiguousVersionCeiling`). Each version carries its whole doc, so a
   * full re-read downloaded a long history on every alt-tab. The delta is
   * exact because saved versions are numbered without gaps and never deleted,
   * and a gap in the list could only lower the ceiling, so the read would ask
   * for more. An idle focus answers `[]` and leaves the list as it was. The
   * open-time read and the stale-write refetches stay FULL: those take their
   * head from the answer.
   *
   * A failed read KEEPS what is on screen, unlike the open-time read above,
   * which has nothing to keep. Focus arrives on wake and reconnect, exactly when
   * requests fail, and blanking the pointer then would hide the badge, hold
   * Publish back and re-word the Triggers column over a network blip — while
   * the kept value is one the server read and every write re-checks.
   *
   * Its own `useGuardedLoad` instance, so it is unmount-safe and latest-wins
   * among focus reads without superseding the globals' re-read on the other
   * instance. The `publishSeq` ticket orders it against the publish state's
   * OTHER readers and its one local writer, a publish, which the hook cannot
   * see.
   */
  const guardedFocusLoad = useGuardedLoad();
  const refreshOnFocus = useCallback(() => {
    void refreshGlobals();
    void refreshWorkspaceSettings();
    const ticket = takeTicket(publishSeq.current);
    const after = contiguousVersionCeiling(versions);
    void guardedFocusLoad(
      (signal) =>
        Promise.all([
          listPipelineVersions(pipelineId, signal, after > 0 ? after : undefined),
          readPublishState(pipelineId, signal),
        ]),
      {
        onData: ([fresh, s]) => {
          if (fresh.length > 0) setVersions((prev) => mergeVersionLists(prev, fresh));
          if (!claimTicket(publishSeq.current, ticket)) return;
          setActive(s.active);
          setGit(s.git);
        },
        onError: () => {},
      },
    );
  }, [refreshGlobals, refreshWorkspaceSettings, guardedFocusLoad, pipelineId, versions]);
  useRefreshOnFocus(refreshOnFocus);

  const nodes = useStore(store, (s) => s.nodes);
  const edges = useStore(store, (s) => s.edges);
  const containers = useStore(store, (s) => s.containers);
  const params = useStore(store, (s) => s.params);
  const variables = useStore(store, (s) => s.variables);
  const globals = useStore(store, (s) => s.globals);
  const outputs = useStore(store, (s) => s.outputs);
  const description = useStore(store, (s) => s.description);
  const annotations = useStore(store, (s) => s.annotations);
  const loaded = useStore(store, (s) => s.loaded);

  const arrangeReason = arrangeDisabledReason({
    ready,
    available: nodes.length > 0,
    previewing,
    busy: previewLocked,
  });

  // #903 — three derived facts the history needs. `headVersion` is read off the
  // versions this page holds rather than off `loaded`: the two part company the
  // moment a save fails, and the head is what a restore is measured against.
  // Through `latestVersion`, whose docblock already claims to be the ONE rule
  // for "highest version" — a second reduce here would be exactly the drift it
  // names.
  // #904 — the head as a WHOLE, not just its number: a restore's CAS basis is
  // the head's id and is read off this same list, so deriving the two
  // separately would be two readers of one fact, free to drift.
  const head = useMemo(() => latestVersion(versions), [versions]);
  const headVersion = head?.version ?? null;

  // The `fetch failed` re-read the sync hook runs on a `null` answer.
  const rereadPublishState = useCallback(() => {
    const ticket = takeTicket(publishSeq.current);
    readPublishState(pipelineId).then(
      (st) => {
        if (!claimTicket(publishSeq.current, ticket)) return;
        setActive(st.active);
        setGit(st.git);
      },
      () => {},
    );
  }, [pipelineId]);

  /**
   * #1476 OR28 slice 6 — the repo compared with this workspace, for the git
   * part of the badge: is this pipeline uncommitted, has main moved. Read when
   * a repo is known to be connected, again whenever the newest saved version
   * changes (a save or restore here, or one the focus re-read found), and on
   * focus. That is often, and is meant to be: the server fetches the remote
   * only when its copy is older than the hoster's `GIT_FETCH_MAX_AGE_SECONDS`,
   * and the comparison itself is local.
   *
   * Any failure clears the reading rather than keeping it — a drift claim the
   * page can no longer back is worse than none, and absence reads as "not
   * said". A `null` answer means the server's own fetch failed, which is
   * recorded on the repo's status; the status is re-read then, through the
   * publish-state ticket, so `fetch failed` replaces the comparison at once
   * instead of on the next focus.
   *
   * #1511 — through the shared hook, which single-flights these three triggers
   * (#1689) and drops an in-flight read when the repo goes away. Not connected
   * includes not yet known, which is only ever the empty state at mount.
   */
  const {
    sync: gitSync,
    refresh: refreshGitSync,
    clear: clearGitSync,
  } = useWorkspaceGitSync(rereadPublishState);
  useEffect(() => {
    if (gitConnected === true) refreshGitSync();
    else clearGitSync();
  }, [gitConnected, headVersion, refreshGitSync, clearGitSync]);
  useRefreshOnFocus(refreshGitSync, gitConnected === true);

  /**
   * #1476 OR28 slice 7 — the pull request open from the working branch, for
   * the git part's `PR #n` link. Read when a repo is connected, when its
   * working branch changes, and on focus — not on save, which cannot open or
   * close a PR. The server asks the host at most once per
   * `GIT_FETCH_MAX_AGE_SECONDS`, so focus reads are cheap. A failed read
   * clears it, and it is not passed on without a repo: no link is better than
   * one the page cannot back.
   */
  const [gitPr, setGitPr] = useState<WorkspaceGitPullRequestReading | undefined>(undefined);
  const guardedPrLoad = useGuardedLoad();
  const refreshGitPr = useCallback(() => {
    void guardedPrLoad((signal) => readWorkspaceGitPullRequest(signal), {
      onData: setGitPr,
      onError: () => setGitPr(undefined),
    });
  }, [guardedPrLoad]);
  // A trigger only: a new working branch is a new question for the server.
  const workingBranch = git?.workingBranch;
  useEffect(() => {
    if (gitConnected === true) refreshGitPr();
  }, [gitConnected, workingBranch, refreshGitPr]);
  useRefreshOnFocus(refreshGitPr, gitConnected === true);
  const entries = useMemo(
    () => historyEntries(versions, loaded?.version ?? null, active?.versionId),
    [versions, loaded, active],
  );
  // #1410 OR19 — the previewed version's row, and its doc once read. Only a
  // version this page lists is previewed; its doc may still be on its way.
  const previewedSummary = useMemo(
    () => versions.find((v) => v.version === previewing) ?? null,
    [versions, previewing],
  );
  const previewedLoad = versionDocOf(previewedSummary?.version ?? null);
  const previewed = previewedLoad?.status === 'ready' ? previewedLoad.doc : null;
  const headLoad = versionDocOf(headNumber);
  const headDoc = headLoad?.status === 'ready' ? headLoad.doc : null;
  /** Why Restore and Publish wait on a previewed version whose doc is not here. */
  const previewDocPendingReason =
    previewedSummary === null
      ? null
      : previewedLoad?.status === 'error'
        ? `v${String(previewedSummary.version)} could not be read. Retry below.`
        : `v${String(previewedSummary.version)} is still loading.`;

  // #1476 OR28 — the toolbar's state badge. `previewed`, not `previewing`: only
  // a version this page holds is actually drawn in place of the editor.
  const editingInput = {
    dirty,
    loadedVersion: loaded?.version ?? null,
    headVersion,
    previewedVersion: previewedSummary?.version ?? null,
    archived,
  };
  const editingBadge = editingState(editingInput);
  const liveBadge = liveState({
    gitConnected,
    active: activeVersionLabel(active, versions),
    canvas: canvasVersion(editingInput),
  });
  // The saved version on (or under) the canvas: the preview, else `loaded`.
  const gitBadge = gitState({
    git,
    source: previewedSummary !== null ? previewed : (loaded ?? null),
    sync: gitSync,
    pipelineId,
    pullRequest: gitConnected === true ? gitPr : undefined,
    zone: displayZone,
  });

  // U16 — `loaded` LEAVES the dep list: `params` moved into the store, and it
  // was the last thing this memo read off the opened version.
  //
  // The two sources are concatenated rather than merged into `validateCanvas`,
  // because they mirror DIFFERENT server gates and only one of them is
  // `validatePipelineDoc`. `nameIssues` mirrors the write SCHEMA
  // (`ParamSchema.name.min(1)` + `refuseDuplicateNames`), which
  // `validatePipelineDoc` never runs — folding it in would break that function's
  // stated contract of being exactly the gate the server calls.
  //
  // #884 — the `validateCanvas` half goes through `readableIssue`, the
  // `nameIssues` half does NOT, and the asymmetry is checkable rather than a
  // judgement call: `nameIssues` messages contain no node or container id at all
  // (`param #1 has no name`, `duplicate param name 'x'`), so there is nothing for
  // the rewrite to do, while every id it WOULD find in one is a param name the
  // operator typed and must keep reading verbatim.
  //
  // Mapping happens here, at the render site, and not inside `validateCanvas` —
  // `ContainerPanel` reads those same strings structurally (see `readableIssue`).
  //
  // #863 — each id-bearing issue is rewritten ONCE and kept paired with its raw
  // string, because the raw form is what `issuesBySubject` attributes on (the
  // rewrite replaces the ids it reads). `nameIssues` names no element, so it is
  // never attributed and joins the full list only.
  //
  // #1669 — the warnings (a doc that saves but fails or skips at run) come out of
  // the same validation pass and are kept apart: they never refuse Save or Debug.
  // Unattributed, so a card and its panel show only the issues that block.
  const { located, warnings: advisoryWarnings } = useMemo(() => {
    const advisories: string[] = [];
    const rewrite = (raw: string) => ({
      raw,
      text: readableIssue(raw, nodes, edges, containers),
    });
    return {
      // #1312 — `policyIssues` mirrors a THIRD gate, the write schema's
      // `StrictNodeSchema.policy`, and names nodes, so it is rewritten too.
      located: [
        ...validateCanvas(nodes, edges, containers, params, variables, globals, advisories),
        ...policyIssues(nodes),
        ...descriptionIssues(nodes),
        ...userPropertiesIssues(nodes, containers),
      ].map(rewrite),
      warnings: advisories.map((raw) => readableIssue(raw, nodes, edges, containers)),
    };
  }, [nodes, edges, containers, params, variables, globals]);
  // #1600 C1b — kept out of the memo above, so a connections refresh does not
  // re-run the whole validation for a warning that reads only the connections.
  const warnings = useMemo(
    () => [
      ...advisoryWarnings,
      ...writeAccessWarnings(nodes, connections).map((raw) =>
        readableIssue(raw, nodes, edges, containers),
      ),
    ],
    [advisoryWarnings, nodes, edges, containers, connections],
  );
  const clientIssues = useMemo(
    () => [
      ...located.map((issue) => issue.text),
      ...nameIssues(params, outputs, variables),
      ...propertyIssues(description, annotations),
    ],
    [located, params, outputs, variables, description, annotations],
  );
  // #1476 OR28 — what the last Validate found that the badges above cannot see
  // (the server's call-graph and debug-callee reads). Listed, attributed, and
  // refusing Save — as the server would — only while the doc is the one it
  // checked: by identity, as `docUnchanged` judges a save, so any edit (a node
  // drag included) retires it and the save's own 400 still stands behind that.
  // `globals` is not part of it: the window-focus refresh replaces that array
  // with the doc unchanged, and the server-only checks never read it.
  const serverCheckCurrent =
    serverCheck !== null &&
    docUnchanged(serverCheck.doc, {
      nodes,
      edges,
      containers,
      params,
      outputs,
      variables,
      description,
      annotations,
    });
  const serverLocated = useMemo(
    () =>
      serverCheckCurrent
        ? serverCheck.raw.map((raw) => ({
            raw,
            text: readableIssue(raw, nodes, edges, containers),
          }))
        : [],
    [serverCheckCurrent, serverCheck, nodes, edges, containers],
  );
  const issues = useMemo(
    () =>
      serverLocated.length === 0
        ? clientIssues
        : [...clientIssues, ...serverLocated.map((issue) => issue.text)],
    [clientIssues, serverLocated],
  );
  const attribution = useMemo(
    () =>
      issuesBySubject(
        serverLocated.length === 0 ? located : [...located, ...serverLocated],
        nodes,
        edges,
        containers,
      ),
    [located, serverLocated, nodes, edges, containers],
  );
  // Held at a STABLE identity while its content is unchanged. `located` is
  // recomputed on every param keystroke, so without this each one would hand
  // the context a fresh map and re-render every box on the canvas for an edit
  // that attributed nothing new. State adjusted during render — React's
  // "information from previous renders" pattern — rather than a ref read.
  const [bySubject, setBySubject] = useState(attribution);
  if (bySubject !== attribution && !sameAttribution(bySubject, attribution)) {
    setBySubject(attribution);
  }
  // #1694 OR42 — the count the Problems button and column go by: warnings too,
  // so a warnings-only doc is listable. Closed in render, as above, the moment
  // the last one goes (`problemsOpen`).
  const hasProblems = issues.length + warnings.length > 0;
  if (problemsOpen && !hasProblems) setProblemsOpen(false);

  /**
   * #1141 — why a save is refused, computed ONCE and read by BOTH buttons that
   * save the working graph (the toolbar's Save and the conflict banner's
   * override). `disabled` and `title` are both derived from it, the idiom
   * `undoReason`/`redoReason`/`arrangeReason` beside it already use, so the two
   * buttons cannot gate differently — which is exactly what had happened: the
   * override omitted `issues` and let an invalid doc reach a client-side
   * `PipelineVersionWriteSchema.parse`, whose throw printed as a raw ZodError.
   *
   * The `ready` arm is live for the toolbar button, which exists while the
   * pipeline is still loading, and inert for the override BY CONSTRUCTION
   * rather than by luck: `conflict` is only ever set from a 409, which can only
   * follow a save, which can only follow a load. `setReady` is called exactly
   * once and only with `true`, so it never goes back.
   */
  const saveReason = saveDisabledReason({ saving, ready, issues, previewing });
  const runReason = runDisabledReason({
    ready,
    archived,
    headVersion,
    previewing: previewing !== null,
  });
  // A refusal arriving (a preview opened, the pipeline archived) CLOSES the Run
  // form rather than hiding it, so it does not spring back open with reset
  // values when the refusal lifts. Render-phase, like `EditorStatusStrip`'s.
  if (runOpen && runReason !== null) setRunFor(null);
  // #1410 OR19 — Run opens on the head's doc, read when the head changes. The
  // wait refuses only the button: a form already open on an older head stays.
  const runButtonReason =
    runReason ??
    (headNumber !== null && headDoc === null ? 'Wait for the pipeline to load.' : null);
  const debugReason = debugDisabledReason({
    ready,
    archived,
    previewing: previewing !== null,
    issueCount: issues.length,
  });
  if (debugOpen && debugReason !== null) setDebugOpen(false);
  const newReason = newTriggerReason({ ready, archived, headVersion });
  const newBinding = newTriggerBinding({ pipelineId, head, active, gitConnected });
  /** Open the Triggers column — on a new form, or on the list — and close
   * version history: one side column at a time, so the canvas keeps its width. */
  const openTriggersColumn = (withNewForm: boolean) => {
    // Not while a restore or save holds the preview: closing history leaves
    // the preview, which every other route into it is locked against.
    if (historyOpen && !previewLocked) closeHistory();
    if (!connectionFormDirty) setConnectionColumn(null);
    setTriggersColumn((open) => ({
      newRequest: withNewForm ? (open?.newRequest ?? 0) + 1 : (open?.newRequest ?? 0),
    }));
  };
  /**
   * #1477 slice 5 — an activity's ＋ New or Edit connection: open the column, closing
   * the other side columns as `openTriggersColumn` does (never a dirty form).
   * A column already holding a typed draft is not replaced under it: the
   * author is pointed at it instead.
   */
  const openConnectionColumn = (request: ConnectionColumnRequest, opener: HTMLElement) => {
    if (connectionFormDirty) {
      showCanvasMsg('Finish or cancel the connection form that is already open.');
      return;
    }
    connectionColumnOpenerRef.current = opener;
    if (historyOpen && !previewLocked) closeHistory();
    if (!triggerFormDirty) setTriggersColumn(null);
    setConnectionColumn((open) => ({ request, seq: (open?.seq ?? 0) + 1 }));
  };
  /* #1476 OR28 — the ticket's rule for a toolbar row that cannot hold every
     act: overflow goes into ⋯, it never wraps or spills. Two things fold, one
     at a time and in this order: Validate — the act used least often of those
     in the row — and then the git part of the badge, the widest pill and the
     one fact with a page of its own to open (Manage → Git). Each folds when
     the row overflows, remembering the width it needed, and comes back only
     once the row is that wide again: comparing against the width that DID
     overflow, not the narrower one without it, is what stops it flapping.
     `folds` holds those widths, last-folded last. Measured on the header's own
     width and on what changes the row's content (the badge's labels, the Save
     label) — not on every render, which would force a layout on every node
     drag. */
  const [folds, setFolds] = useState<readonly number[]>([]);
  const foldable = gitBadge === null ? 1 : 2;
  const headerWidth = useElementSize(headerRef, 'width');
  const rowContent = `${editingBadge.label}|${liveBadge?.label ?? ''}|${gitBadge?.label ?? ''}|${gitBadge?.link?.label ?? ''}|${String(saving)}`;
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (header === null) return;
    const last = folds.at(-1);
    if (last !== undefined && (header.clientWidth >= last || folds.length > foldable)) {
      setFolds((f) => f.slice(0, -1));
    } else if (header.scrollWidth > header.clientWidth && folds.length < foldable) {
      setFolds((f) => [...f, header.scrollWidth]);
    }
  }, [headerWidth, rowContent, folds, foldable]);
  const validateFolded = folds.length >= 1;
  const gitFolded = folds.length >= 2;
  const validateReason = validateDisabledReason({
    ready,
    previewing: previewing !== null,
    validating,
  });

  /**
   * #1476 OR28 — Validate: run the server's save gate over the working graph as
   * a dry run, open Problems if it lists anything, and say how many there are. The editor's badges
   * already mirror most of that gate; the server adds what needs its database.
   *
   * A draft that cannot even be SENT (the client's write-schema badges — a
   * nameless param, a bad policy — make the body refuse to parse) is already
   * listed in Problems, so that refusal announces the listed count rather than
   * an error. Only a Validate that found nothing to point at says it failed.
   */
  async function onValidate() {
    const s = store.getState();
    const checked = docOf(s);
    const clientRaw = new Set(located.map((issue) => issue.raw));
    const clientCount = clientIssues.length;
    // #1694 OR42 — Validate opens Problems on its answer, and only when the
    // column would list something (warnings included, as the toggle counts
    // them): an open flag with nothing to list would show the column on the
    // next issue to arrive, mid-edit.
    const listed = clientCount + warnings.length;
    setDockOpen(true);
    setValidating(true);
    try {
      const result = await validatePipelineDraft(pipelineId, draftBody(s));
      // Edited while the check was in flight: the answer is about a doc that
      // is no longer on screen. Said, so a quiet button does not read as a pass.
      if (!docUnchanged(checked, store.getState())) {
        showCanvasMsg('Validation: the graph changed while it was checked — validate again.');
        return;
      }
      const found = serverOnlyIssues(result, clientRaw);
      setServerCheck({ doc: checked, raw: found.raw });
      if (listed + found.raw.length > 0) setProblemsOpen(true);
      showCanvasMsg(validationAnnouncement(clientCount + found.raw.length, found.truncated));
    } catch (err) {
      setServerCheck(null);
      // The draft's own body refused to parse before any request: that is the
      // write-schema badges already in Problems, so it reports their count. Any
      // other failure means the save check did not run, and says so.
      showCanvasMsg(
        err instanceof ZodError && clientCount > 0
          ? validationAnnouncement(clientCount)
          : `Validation could not run: ${messageOf(err)}`,
      );
      if (listed > 0) setProblemsOpen(true);
    } finally {
      setValidating(false);
    }
  }

  /**
   * Save the working graph as a new version, based on `basedOnVersionId`.
   *
   * #904 — the basis is a PARAMETER rather than read from `loaded` inside,
   * because the two callers disagree about it on purpose. An ordinary Save
   * declares the version the canvas is open on; "save anyway" (after a refusal)
   * declares the head that refused it, which is the operator explicitly saying
   * "yes, advance past that one". Both are honest CAS assertions — neither is a
   * force flag, and there is deliberately no server-side way to skip the check.
   */
  const saveWith = useCallback(
    async (basedOnVersionId: string | null) => {
      setSaving(true);
      setSaveMsg(null);
      // Snapshot the exact graph being saved. Store mutations always produce new
      // array references, so reference-equality tells us whether the operator
      // edited during the in-flight POST.
      const savedNodes = store.getState().nodes;
      const savedEdges = store.getState().edges;
      // #746 — containers ride along in the snapshot and the race check below.
      // Still redundant today, but no longer for the reason first written here,
      // and the update is the point: that comment said EVERY writer of
      // `containers` also writes `nodes`, and named the two that then existed
      // (`deleteNode`, `loadVersion`). #748's `deleteContainer` is the third, and
      // it does NOT write `nodes` — the case the line was added in anticipation of
      // has arrived. What keeps it redundant now is `edges`: `deleteContainer`
      // filters that array unconditionally, so it always hands back a fresh
      // reference and the edge check catches the race first. A future
      // container-ONLY mutator would leave this the only check standing, which is
      // why it stays.
      const savedContainers = store.getState().containers;
      // U16 — the typed contract rides in the same snapshot, and in the same race
      // check. Every param and output action writes `params`/`outputs` and nothing
      // else, so an edit made during the in-flight POST would be invisible to all
      // three of the checks above it.
      //
      // It is NOT the first such writer, though an earlier draft of this comment
      // claimed so: `createContainer` and `setNodesContainer` both write
      // `containers` alone. What the checks together now assert is the
      // property that actually matters — they cover every doc field the store
      // owns, and every action mints a fresh array reference, so no concurrent
      // edit can be silently overwritten by the rebase.
      const savedParams = store.getState().params;
      const savedOutputs = store.getState().outputs;
      const savedVariables = store.getState().variables;
      const savedDescription = store.getState().description;
      const savedAnnotations = store.getState().annotations;
      try {
        const created = await createPipelineVersion(
          pipelineId,
          toVersionBody(
            savedNodes,
            savedEdges,
            savedContainers,
            savedParams,
            savedOutputs,
            savedVariables,
            savedDescription,
            savedAnnotations,
            basedOnVersionId,
          ),
        );
        const s = store.getState();
        if (
          docUnchanged(
            {
              nodes: savedNodes,
              edges: savedEdges,
              containers: savedContainers,
              params: savedParams,
              outputs: savedOutputs,
              variables: savedVariables,
              description: savedDescription,
              annotations: savedAnnotations,
            },
            s,
          )
        ) {
          // Nothing changed during the request: rebase fully onto the new
          // immutable version (clears `dirty`, and the next save carries THIS
          // version's params/outputs).
          s.loadVersion(created);
        } else {
          // The operator kept editing while the save was in flight — keep their
          // edits (and `dirty`), but point `loaded` at the new version so the
          // next save carries forward from it.
          s.rebaseLoaded(created);
        }
        // #903 — the history is appended to rather than refetched: the server
        // just told us the whole row, and a refetch would race the next save.
        setVersions((prev) => mergeVersionLists(prev, [versionSummaryOf(created)]));
        putVersionDoc(created);
        // #904 — the save landed, so whatever conflict sent us here is over.
        setConflict(null);
        setSaveMsg(`Saved v${created.version}.`);
      } catch (err) {
        if (isStaleWrite(err)) {
          // #904 — someone else saved while this canvas was open. The store is
          // NOT touched: their work is on the server, this operator's is on
          // screen, and the whole effect of the refusal is that neither moved.
          //
          // The versions are REFETCHED rather than left as they were, and that is
          // load-bearing three times over: the message names the head, the
          // history panel is fed from this array (so a "look at it" that led to a
          // list without it in would be a dead end), and `headVersion` — which
          // every restore refusal and confirmation is measured against — would
          // otherwise keep naming a version that is no longer newest. The refetch
          // is the one thing that makes the page honest again.
          try {
            const fresh = await listPipelineVersions(pipelineId);
            setVersions((prev) => mergeVersionLists(prev, fresh));
            const head = latestVersion(fresh);
            if (head) {
              setConflict(head);
              setSaveMsg(null);
              return;
            }
          } catch {
            // Fall through to the plain message: a refusal we cannot describe is
            // still a refusal, and reporting it as a success would be the one
            // unacceptable outcome. No conflict is set, so no "save anyway"
            // button offers a basis we failed to read.
          }
        }
        // #844 GL3 — a refusal may be over a global renamed or deleted since the
        // canvas read the list; re-read it so the badges catch up.
        if (!isStaleWrite(err)) void refreshGlobals();
        setConflict(null);
        setSaveMsg(
          // A stale write we could not describe (the refetch above threw) must
          // NOT print the server's own sentence: it names an internal pipeline
          // id, exactly as the restore path documents. Any other failure is the
          // server's to explain and passes through.
          isStaleWrite(err)
            ? 'Not saved: this pipeline changed while you were editing, and the version list could not be refreshed. Your changes are still here — reload the page to see what landed.'
            : `Save failed: ${messageOf(err)}`,
        );
      } finally {
        setSaving(false);
      }
    },
    [pipelineId, store, refreshGlobals, putVersionDoc],
  );

  /** An ordinary Save: the basis is the version this canvas is open on. */
  const onSave = useCallback(
    () => saveWith(store.getState().loaded?.id ?? null),
    [saveWith, store],
  );

  /**
   * #1569 OR37 — "Clone vN as new pipeline": a new pipeline whose first version
   * is a copy of the stored vN, never of the canvas (which may be dirty, or on
   * another version). The source row is read fresh for its folder and
   * concurrency cap, which the editor does not hold. The tree refresh is not
   * awaited and never rejects, so a clone that landed is never reported as a
   * failure — which would invite a retry into a second copy.
   */
  const compareOlder = compare && versionDocOf(compare.older);
  const compareNewer = compare && versionDocOf(compare.newer);
  const compareColumn =
    compare !== null && compareOlder && compareNewer ? (
      <PipelineCompareColumn
        older={{ version: compare.older, load: compareOlder }}
        newer={{ version: compare.newer, load: compareNewer }}
        onRetry={retryVersionDoc}
        onClose={() => {
          setCompare(null);
          compare.returnFocus();
        }}
      />
    ) : null;

  const onClone = useCallback(
    async (version: number, name: string) => {
      const clone = await duplicatePipeline(await getPipeline(pipelineId), name, version);
      void pipelinesStore.getState().refresh();
      return clone;
    },
    [pipelineId],
  );

  /**
   * #903 — restore the previewed version by minting a NEW version from ITS doc.
   *
   * Three properties are load-bearing and each is easy to lose:
   *
   *  - the body comes from the previewed version (`restoreBodyFrom`), never
   *    from the working canvas and never via `loadVersion`, which re-lowers
   *    nodes and drops dangling edges without saying so;
   *  - the refusal is re-checked HERE and not only on the disabled button,
   *    because `dirty` can turn true between render and click;
   *  - a REJECTED restore leaves the preview exactly as it was and does not
   *    touch the store. An old doc can genuinely fail today's write gate —
   *    `createPipelineVersion` runs `validatePipelineDoc` on the server
   *    (`repo/pipeline-versions.ts:190`) and the rules have moved since some of
   *    these versions were minted — so this is an expected path, not a
   *    theoretical one, and it must not half-apply.
   */
  const onRestore = useCallback(async () => {
    if (previewed === null) return;
    const refusal = restoreRefusal({ dirty, selectedVersion: previewed.version, headVersion });
    if (refusal !== null) {
      setSaveMsg(refusal);
      return;
    }
    // #1397 — `primary`, not `danger`: a restore mints a new version and keeps
    // every old one. While the dialog asks, the editor stays unmounted behind
    // the preview and every value below is the one the operator read; the
    // version list is also the CAS basis, so a list that moved fails the write.
    if (
      !(await confirm({
        message: restoreConfirmMessage({ selectedVersion: previewed.version, headVersion }),
        confirmLabel: 'Restore',
        tone: 'primary',
      }))
    ) {
      return;
    }
    setRestoring(true);
    setSaveMsg(null);
    try {
      // Snapshotted BEFORE the POST, for the same reason `onSave` does it.
      // An earlier draft called the race check unnecessary here — "the editor
      // is UNMOUNTED behind the preview, so there is no concurrent edit to
      // overwrite" — and that was false: it held only while the operator could
      // not LEAVE the preview mid-flight, which nothing enforced. Every exit is
      // locked while `restoring` now (see `previewLocked`), so the editor
      // really does stay unmounted — but the guarantee is "no write of ours
      // destroys an edit", and that belongs in the write, not in three
      // `disabled` attributes a fourth exit route would quietly bypass.
      const before = store.getState();
      // #904 — a restore is a save and declares a CAS basis too, but NOT the
      // one a save declares. A save asserts about the version its working graph
      // came from (`loaded`); a restore asserts about the version list the
      // operator was reading when they picked a row, which is `versions`.
      //
      // The two part company exactly when it matters. After a refused save
      // `loaded` still points at the old version by construction — nothing
      // re-points it on that path — so a `loaded`-based basis would make EVERY
      // restore 409 for as long as the conflict banner stood, with the only
      // exits being "save anyway" or a page reload. `versions` is refetched by
      // that same refusal, so it is both truthful and current.
      const created = await createPipelineVersion(
        pipelineId,
        restoreBodyFrom(previewed, head?.id ?? null),
      );
      setVersions((prev) => mergeVersionLists(prev, [versionSummaryOf(created)]));
      putVersionDoc(created);
      const s = store.getState();
      if (docUnchanged(before, s)) {
        s.loadVersion(created);
        setPreviewing(null);
        // The restore advanced the head, so any earlier save conflict is over —
        // its banner would otherwise stand naming versions that now exist.
        setConflict(null);
        setSaveMsg(`Restored v${previewed.version} as v${created.version}.`);
      } else {
        // BELT AND SUSPENDERS, not a live path: with `previewLocked` holding
        // all three exits shut, nothing can edit the doc between the snapshot
        // above and here, so this branch is currently unreachable through the
        // UI. It stays because the thing it guards is a GUARANTEE and the locks
        // are only an affordance — the reported bug was precisely an exit route
        // nobody had noticed, and a fourth one added later would reach here
        // rather than destroy work. Kept deliberately rather than trimmed.
        //
        // The restore SUCCEEDED — v`created` exists and holds the restored doc.
        // Only the canvas rebase is withheld, so say exactly that rather than
        // reporting a failure the server did not have. `rebaseLoaded` also
        // avoids the second hazard `loadVersion` would hit on a remounted
        // editor: it writes no node positions, so nothing lands half-applied.
        s.rebaseLoaded(created);
        setSaveMsg(
          `Restored v${previewed.version} as v${created.version}, but your canvas was left alone — it has edits that a restore would have discarded. Preview v${created.version} to load it.`,
        );
      }
    } catch (err) {
      if (isStaleWrite(err)) {
        // #904 — the head moved while this history list was on screen, so the
        // row that was clicked was chosen against a list that is now out of
        // date. Refetch and say so, rather than printing the server's sentence:
        // that names an internal pipeline id, and it leaves the list — and
        // every `v{head+1}` promise measured off it — stale.
        //
        // Deliberately NOT the save-conflict banner: that offers to save the
        // WORKING graph, which is not what was being attempted here.
        try {
          const fresh = await listPipelineVersions(pipelineId);
          setVersions((prev) => mergeVersionLists(prev, fresh));
          setSaveMsg(describeRestoreConflict(latestVersion(fresh)?.version ?? null));
          return;
        } catch {
          // Fall through: a refusal we cannot describe is still a refusal, and
          // reporting it as a success would be the one unacceptable outcome.
        }
      }
      setSaveMsg(`Restore failed: ${messageOf(err)}`);
    } finally {
      setRestoring(false);
    }
  }, [
    dirty,
    head,
    headVersion,
    pipelineId,
    previewed,
    store,
    confirm,
    setPreviewing,
    putVersionDoc,
  ]);

  /**
   * #979 — make the previewed version the active published one.
   *
   * Publishing mints nothing and rebases nothing: it appends one pointer event.
   * So unlike a restore this touches neither `versions` nor the canvas store,
   * and it deliberately does NOT join `previewLocked` — the editor stays exactly
   * as it was.
   *
   * The refusal is re-checked here and not merely relied on from the disabled
   * button: the button's state is a render-time read, and the pointer can move
   * between the render and the click.
   */
  const onPublish = useCallback(async () => {
    if (previewed === null) return;
    const check = { selected: previewed, active, gitConnected, archived };
    const refusal = publishRefusal(check);
    if (refusal !== null) {
      setSaveMsg(refusal);
      return;
    }
    // Narrowing for TypeScript AND a genuine guard: `publishRefusal` returns
    // non-null for `undefined`, so this is unreachable — but the CAS argument is
    // too important to rest on a function's return value alone.
    if (active === undefined) return;
    // #1397 — `primary`: publishing moves a pointer and destroys nothing. The
    // pointer can move while the dialog asks; `expectedActiveVersionId` is the
    // one this page read, so the server refuses a publish over a moved pointer.
    if (
      !(await confirm({
        message: publishConfirmMessage({
          selectedVersion: previewed.version,
          activeVersion: activeVersionLabel(active, versions),
        }),
        confirmLabel: 'Publish',
        tone: 'primary',
      }))
    ) {
      return;
    }

    setPublishing(true);
    try {
      const result = await publishPipeline(pipelineId, {
        toVersionId: previewed.id,
        // The pointer this page read, stated positively. `null` here is the
        // claim "never published", which the refusal ladder above has already
        // established is a fact and not an unread.
        expectedActiveVersionId: active === null ? null : active.versionId,
      });
      // The response CARRIES the post-call pointer, so re-reading it would be a
      // round trip for a fact already in hand (the same move the restore makes
      // with the version it just minted). It is the newest fact, so it voids
      // any publish-state read still in flight (#1502).
      claimTicket(publishSeq.current, takeTicket(publishSeq.current));
      setActive(result.active);
      setSaveMsg(
        publishOutcomeMessage({ published: result.published, selectedVersion: previewed.version }),
      );
    } catch (err) {
      if (isPublishRefused(err)) {
        // All four refusal causes share one 409 code, so this cannot say WHICH.
        // Re-read the state — the page is otherwise left asserting a pointer the
        // server has just contradicted — and describe what it now shows.
        let fresh: ActivePipelineVersion | null | undefined;
        const ticket = takeTicket(publishSeq.current);
        try {
          const s = await readPublishState(pipelineId);
          fresh = s.active;
          if (claimTicket(publishSeq.current, ticket)) {
            setActive(s.active);
            setGit(s.git);
          }
        } catch {
          fresh = undefined;
          if (claimTicket(publishSeq.current, ticket)) {
            setActive(undefined);
            setGit(undefined);
          }
        }
        // Through the ONE resolver, so a failed re-read stays `undefined` and a
        // version this page cannot name stays distinct from "nothing published".
        // Both were collapsed to `null` here, and both read as a false fact.
        setSaveMsg(describePublishRefusal(activeVersionLabel(fresh, versions)));
        return;
      }
      setSaveMsg(`Publish failed: ${messageOf(err)}`);
    } finally {
      setPublishing(false);
    }
  }, [active, archived, gitConnected, pipelineId, previewed, versions, confirm]);

  /* #1397 — the ⋯ menu's id, so a confirm opened from one of its items can
     hand focus back to it: the item that asked is unmounted by then. */
  const moreActionsId = useId();

  /**
   * #1397 — Export from the editor. It downloads what the SERVER holds, i.e.
   * the latest SAVED version: the menu says so while there are unsaved edits,
   * because exporting the file and finding the edits missing is the surprise.
   */
  const onExport = useCallback(async () => {
    setActionMsg(null);
    try {
      await downloadPipelineExport({ id: pipelineId, name: pipelineName });
    } catch (err) {
      setActionMsg(`Could not export “${pipelineName}”: ${messageOf(err)}`);
    }
  }, [pipelineId, pipelineName]);

  /**
   * #1397 — Archive from the editor, through the SAME confirmation text the
   * pipelines list uses (`archiveConfirmMessage`). An archived pipeline refuses
   * every save, so unsaved edits are named too: they stay on the canvas but
   * cannot be saved until the pipeline is unarchived.
   */
  const onArchive = useCallback(async () => {
    const message = dirty
      ? `${archiveConfirmMessage(pipelineName)}\n\nYour unsaved changes stay in the editor, but cannot be saved until you unarchive it.`
      : archiveConfirmMessage(pipelineName);
    const confirmed = await confirm({
      message,
      confirmLabel: 'Archive',
      restoreFocus: () => document.getElementById(moreActionsId),
    });
    if (!confirmed) return;
    setActionMsg(null);
    setArchiving(true);
    try {
      onArchived(await archivePipeline(pipelineId));
    } catch (err) {
      setActionMsg(`Could not archive “${pipelineName}”: ${messageOf(err)}`);
    } finally {
      setArchiving(false);
    }
  }, [confirm, dirty, moreActionsId, onArchived, pipelineId, pipelineName]);

  const archiveReason = archived
    ? 'This pipeline is already archived.'
    : archiving
      ? 'Archiving…'
      : saving || restoring || publishing || unarchiving
        ? 'Wait for the current action to finish.'
        : null;

  return (
    <section aria-labelledby="canvas-heading" className="canvas-page">
      {leaveGuard.routeHold}
      {/* #1396 — over the editor, not in its flow: asking must not move the
          canvas (#1393). Escape keeps editing, as it does in a drawer. */}
      {leaveGuard.confirming && (
        <div
          className="editor-leave-prompt"
          // Only catches Escape bubbling up from the alertdialog inside.
          role="presentation"
          onKeyDown={(e) => {
            if (!isUnhandledEscape(e)) return;
            e.preventDefault();
            leaveGuard.keep();
          }}
        >
          <UnsavedChangesPrompt guard={leavePrompt} keepRef={leaveKeepRef} />
        </div>
      )}
      <PageHeader
        title={pipelineName}
        headingId="canvas-heading"
        // The toolbar row truncates a long name (#1475); the hover has it whole.
        headingTitle={pipelineName}
        ref={headerRef}
        adornment={
          <>
            {/* #1476 OR28 — nothing until the load lands: an empty version list
            before then would read as "Not saved" on every open. */}
            {ready && (
              <EditorStateBadge
                editing={editingBadge}
                live={liveBadge}
                git={gitFolded ? null : gitBadge}
              />
            )}
            {/* #1393 — every notice lives in ONE fixed-height strip, so none of them
            resizes the canvas by arriving or leaving. The standing ones keep their
            role, class and buttons unchanged; only where they are drawn moved.
            Order is priority, but at most one of them can hold at a time: an
            archived pipeline's save is refused before it can conflict, and a
            failed load has nothing to save. The two that carry acts are in
            `EditorNotices.tsx` (#907, #904).
            #1475 OR27 — the strip is a slot IN this toolbar row, between the
            title and the actions, so it costs the canvas no height of its own. */}
            <EditorStatusStrip
              standing={[
                archived && {
                  key: 'archived',
                  node: (
                    <ArchivedNotice
                      unarchiving={unarchiving}
                      error={unarchiveError}
                      onUnarchive={() => void onUnarchive()}
                    />
                  ),
                },
                conflict && {
                  key: 'conflict',
                  node: (
                    <SaveConflictNotice
                      version={conflict.version}
                      onPreview={() => {
                        // Show them the version that landed, in the surface that
                        // already exists for it (#903) — a prose pointer to a panel
                        // they then have to find is not the same thing.
                        setHistoryOpen(true);
                        setPreviewing(conflict.version);
                        // One side column at a time, as the ⋯ menu's item.
                        if (!triggerFormDirty) setTriggersColumn(null);
                        if (!connectionFormDirty) setConnectionColumn(null);
                      }}
                      previewLocked={previewLocked}
                      previewReason={historyDisabledReason}
                      // Re-declares the CAS basis as the head that refused us — an
                      // informed assertion, not a bypass. If a THIRD save has landed in
                      // the meantime, this is refused again and lands right back here
                      // with the newer head, which is the correct behaviour and not a
                      // loop to be short-circuited.
                      onSaveAnyway={() => void saveWith(conflict.id)}
                      saveReason={saveReason}
                    />
                  ),
                },
                loadError !== null && {
                  key: 'load',
                  node: (
                    <p className="error" role="alert">{`Could not load pipeline: ${loadError}`}</p>
                  ),
                },
              ].filter((n) => n !== false && n !== null)}
              transient={[
                // `role="status"` so a keyboard-driven copy/paste — which changes
                // nothing an operator is looking at — is still announced.
                { key: 'canvas', text: canvasMsg, role: 'status' },
                { key: 'save', text: saveMsg },
                // `status`, so a failed Export or Archive — chosen from a menu that
                // has closed by the time it fails — is still announced.
                { key: 'action', text: actionMsg, role: 'status' },
                {
                  key: 'run',
                  text: runStarted?.text ?? null,
                  ...(runStarted !== null
                    ? { link: { to: runDetailPath(runStarted.runId), label: 'Open run' } }
                    : {}),
                },
              ]}
            />
          </>
        }
      >
        {/* U17 — undo/redo. Before the Save button because they act on the
              working graph that Save is about to mint, and in that order.
              `onMouseDown={preventDefault}` keeps the click from moving focus
              off whatever the operator was editing: pressing Undo should not
              also blur the field they are typing in.

              #1397 — icon buttons. The tooltip is the native `title`, not
              Fluent's `Tooltip`: these are DISABLED most of the time, a
              disabled button fires no pointer events, and so a Fluent tooltip
              would never show the one thing worth saying then — why. */}
        <button
          type="button"
          className="icon-button editor-header__icon-button"
          aria-label="Undo"
          onClick={() => store.getState().undo()}
          disabled={undoReason !== null}
          title={undoReason ?? 'Undo the last edit (⌘Z)'}
          onMouseDown={(e) => e.preventDefault()}
        >
          <ArrowUndoRegular aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button editor-header__icon-button"
          aria-label="Redo"
          onClick={() => store.getState().redo()}
          disabled={redoReason !== null}
          title={redoReason ?? 'Redo the last undone edit (⇧⌘Z)'}
          onMouseDown={(e) => e.preventDefault()}
        >
          <ArrowRedoRegular aria-hidden="true" />
        </button>
        {/* #1397 — the header's ONE primary act: Save keeps the work. Run and
              Debug sit beside it as ordinary buttons, so the region never
              offers two equally loud choices. */}
        <button
          type="button"
          className="primary"
          onClick={() => void onSave()}
          /* The named reason, not a hand-written copy of the terms: every
               refusal this button carries — including "previewing", where Save
               would otherwise mint a version of a graph the operator cannot see
               — is stated once in `saveDisabledReason`. */
          disabled={saveReason !== null}
          title={saveReason ?? undefined}
          /* Both, by id: a present `aria-describedby` REPLACES `title` as the
               description, so naming only the dirty note would silence the
               refusal reason on the case that has both — the usual one. */
          aria-describedby={
            [dirty ? unsavedId : null, saveReason !== null ? saveReasonId : null]
              .filter((id) => id !== null)
              .join(' ') || undefined
          }
        >
          {saving ? 'Saving…' : 'Save version'}
          {/* #1393 — the dirty state is this dot, not a paragraph under the
                canvas that shrank it on the first edit. Always rendered and
                hidden by `visibility`, so the button does not widen when it
                appears. Out of the accessible NAME ("Save version" stays
                stable); the description carries it. */}
          <span className="dirty-dot" aria-hidden="true" data-dirty={dirty}>
            •
          </span>
        </button>
        {dirty && (
          <span id={unsavedId} className="visually-hidden">
            Unsaved changes
          </span>
        )}
        {saveReason !== null && (
          <span id={saveReasonId} className="visually-hidden">
            {saveReason}
          </span>
        )}
        {/* #1476 OR28 — Validate: the save's own check, without saving.
              In ⋯ instead while the row is too narrow (`validateFolded`). */}
        {!validateFolded && (
          <button
            type="button"
            disabled={validateReason !== null}
            title={validateReason ?? VALIDATE_TITLE}
            onClick={() => void onValidate()}
          >
            Validate
          </button>
        )}
        {/* #1573 OR38 — Code, ADF's `{}`: the whole draft as JSON, in a
              column beside the canvas. */}
        <button
          type="button"
          ref={codeButtonRef}
          className="icon-button editor-header__icon-button"
          aria-label="Code"
          aria-pressed={codeOpen}
          title={codeOpen ? 'Hide the pipeline as JSON' : 'Show the pipeline as JSON'}
          disabled={!ready || previewedSummary !== null}
          onClick={() => setCodeOpen((o) => !o)}
        >
          <BracesRegular aria-hidden="true" />
        </button>
        {/* #1395 OR4 — the run forms. The anchor positions them over the
              canvas, so opening one moves nothing (#1393). */}
        <span className="run-now-anchor">
          {/* #1395 slice 3 — Debug: run the working graph as it stands, saved
                or not, as a hidden debug version. */}
          <button
            type="button"
            aria-expanded={debugOpen}
            disabled={debugReason !== null}
            title={debugReason ?? DEBUG_TITLE}
            onClick={() => {
              setRunStarted(null);
              setRunFor(null);
              setDebugOpen((o) => !o);
            }}
          >
            Debug
          </button>
          <EditorTriggerMenu
            buttonRef={triggerButtonRef}
            runReason={runButtonReason}
            headVersion={headVersion}
            dirty={dirty}
            onTriggerNow={() => {
              // Like every save opening with `setSaveMsg(null)`: the next
              // Run owns the notice, so it always describes the latest run.
              setRunStarted(null);
              setDebugOpen(false);
              setRunFor(headDoc);
            }}
            newReason={newReason}
            newBinding={newBinding}
            gitConnected={gitConnected}
            onNewTrigger={() => openTriggersColumn(true)}
            onEditTriggers={() => openTriggersColumn(false)}
            onViewTriggers={() => void navigate(triggersPath(pipelineId))}
          />
          {runFor !== null && runReason === null && (
            <RunNowPanel
              key={runFor.id}
              pipelineId={pipelineId}
              version={runFor}
              dirty={dirty}
              onClose={() => setRunFor(null)}
              onStarted={(runId) => {
                setRunFor(null);
                setRunStarted({ text: `Run started from v${String(runFor.version)}.`, runId });
                setEditorRun({ runId, version: runFor });
              }}
            />
          )}
          {debugOpen && debugReason === null && (
            <DebugRunPanel
              // Re-seeded when the draft's params change under an open form,
              // so its rows never describe params the draft no longer has.
              key={JSON.stringify(params)}
              pipelineId={pipelineId}
              params={params}
              draft={() => draftBody(store.getState())}
              onClose={() => setDebugOpen(false)}
              onStarted={(result) => {
                setDebugOpen(false);
                setRunStarted({
                  text: debugStartedText(result.retentionDays),
                  runId: result.runId,
                });
                setEditorRun({ runId: result.runId, version: result.pipelineVersion });
              }}
            />
          )}
        </span>
        <EditorMoreMenu
          id={moreActionsId}
          validateFolded={validateFolded}
          onValidate={() => void onValidate()}
          validateReason={validateReason}
          gitFolded={gitFolded}
          gitBadge={gitBadge}
          onOpenGit={() => void navigate('/manage/git')}
          onArrange={onArrange}
          arrangeReason={arrangeReason}
          // `previewLocked` — closing the list also drops the preview
          // (below), which would remount the editor mid-restore.
          historyDisabled={!ready || previewLocked}
          historyReason={historyDisabledReason}
          historyOpen={historyOpen}
          onToggleHistory={() => {
            if (historyOpen) closeHistory();
            else {
              setHistoryOpen(true);
              // One side column at a time — unless the Triggers column
              // holds an unsaved form, which is never closed under it.
              if (!triggerFormDirty) setTriggersColumn(null);
              if (!connectionFormDirty) setConnectionColumn(null);
            }
          }}
          dirty={dirty}
          onExport={() => void onExport()}
          onArchive={() => void onArchive()}
          archiveReason={archiveReason}
        />
      </PageHeader>

      {/* #1475 OR27 — the editor (or a preview) and the version-history column
          side by side. History used to be a band ABOVE the editor, so opening it
          pushed the canvas down; as a column it takes width instead, and the
          canvas top never moves. */}
      <div className="canvas-body">
        {/* The preview REPLACES the editor rather than hiding it, and that is
          correctness rather than tidiness: React Flow owns a node's position
          once its id is in the view array, so a restore into a live canvas
          would write the restored positions to the domain and leave the head's
          on screen. Unmounting here means the editor remounts empty after a
          restore and reads the restored geometry. */}
        {ready && previewedSummary !== null && (
          <div className="canvas-preview" data-testid="canvas-preview">
            {/* #1410 OR19 — the bar stands while the version's doc is read, so
              the preview can be left at once; Restore and Publish wait for it. */}
            <VersionPreviewBar
              version={previewedSummary.version}
              refusal={
                previewed === null
                  ? previewDocPendingReason
                  : restoreRefusal({
                      dirty,
                      selectedVersion: previewed.version,
                      headVersion,
                    })
              }
              restoring={restoring}
              publishRefusal={
                previewed === null
                  ? previewDocPendingReason
                  : publishRefusal({
                      selected: previewed,
                      active,
                      gitConnected,
                      archived,
                    })
              }
              publishing={publishing}
              onPublish={() => void onPublish()}
              onRestore={() => void onRestore()}
              onBackToEditing={() => {
                setPreviewing(null);
              }}
            />
            {/* `showStatus={false}` — there is no run behind a stored version, so
                the monitor's "not projected" would be a sentence about a run that
                does not exist. */}
            {/* KEYED BY VERSION, and this is not cosmetic. `RunCanvas` was built
                for a doc that is immutable for its whole lifetime, so switching
                `doc` on a live instance leaves two things stale that nothing
                rebuilds: `mergeRunNodes` keeps a container box WHOLE when its
                `data` is unchanged, and a box's geometry, handles and child count
                live OUTSIDE `data` — with no status to differ, two versions'
                boxes compare equal, so a loop that gained a child would keep the
                previous version's width and draw that child outside the container
                it is in. And `fitView` is init-only, so a 2-node version followed
                by a 20-node one would stay at the first version's viewport with
                the rest culled by `onlyRenderVisibleElements`. Remounting is the
                same answer this page already gives for the editor. */}
            {previewed !== null ? (
              <RunCanvas
                key={previewed.id}
                doc={previewed}
                state={null}
                showStatus={false}
                datasets={datasets}
                selectedNodeId={previewed.version === requestedVersion ? requestedNode : undefined}
              />
            ) : (
              previewedLoad !== null &&
              previewedLoad.status !== 'ready' && (
                <VersionDocPending
                  version={previewedSummary.version}
                  load={previewedLoad}
                  onRetry={() => retryVersionDoc(previewedSummary.version)}
                />
              )
            )}
          </div>
        )}

        {ready && previewedSummary === null && (
          /* #863 — one provider over the canvas AND the property panel, so a box's
           badge and the panel's list read the same attribution. */
          <SubjectIssuesContext.Provider value={bySubject}>
            {/* #1395 OR4 — the editor's run, over the canvas and in the dock. */}
            <EditorRunProvider run={editorRun}>
              <div
                ref={canvasGridRef}
                className={dockRight ? 'canvas-grid canvas-grid--dock-right' : 'canvas-grid'}
                /* Folded, the track is the rail's; the stored width is kept for
                 unfolding to restore. */
                style={
                  {
                    [TOOLBOX_WIDTH_VAR]: `${String(toolboxRail ? TOOLBOX_RAIL_WIDTH : toolboxWidth)}px`,
                  } as CSSProperties
                }
              >
                {/* The toolbox is OUTSIDE the provider; the canvas reads the drop
              position via `useReactFlow` on its own side of the drag. */}
                <ActivityToolbox store={store} id={toolboxId} />
                <ToolboxSplitter gridRef={canvasGridRef} toolboxId={toolboxId} />
                {/* #852 / #844 — U7's dock: by default the canvas takes the width
                and the properties sit under it (ADF's layout), and one dock
                serves both the activity forms and the pipeline's params/outputs.
                #1475 — or beside it, per viewer. The position is a CLASS on the same tree, never a
                second branch: the dock holds drafts a remount would drop. */}
                <div
                  className={[
                    'canvas-main',
                    dockRight && 'canvas-main--dock-right',
                    dockExpanded && 'canvas-main--dock-expanded',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  ref={canvasMainRef}
                >
                  <div className="canvas-wrap">
                    <ReactFlowProvider>
                      <FlowCanvas
                        store={store}
                        fitSignal={fitSignal}
                        measuredSizesRef={measuredSizesRef}
                        datasets={datasets}
                        onNotice={showCanvasMsg}
                        onCommand={onCanvasCommand}
                        commandDisabledReason={canvasCommandReason}
                      />
                    </ReactFlowProvider>
                  </div>
                  {dockOpen && (
                    <DockSplitter
                      key={dockPosition}
                      columnRef={canvasMainRef}
                      dockRef={dockRef}
                      dockId={dockId}
                      position={dockPosition}
                      expanded={dockExpanded}
                    />
                  )}
                  <PropertyDock
                    store={store}
                    pipelineId={pipelineId}
                    connections={connections}
                    datasets={datasets}
                    onNotice={showCanvasMsg}
                    onConnectionColumn={openConnectionColumn}
                    busy={previewLocked}
                    dockId={dockId}
                    dockRef={dockRef}
                    expanded={dockExpanded}
                    onExpandedChange={setDockExpanded}
                    problemsOpen={problemsOpen}
                    onProblemsOpenChange={setProblemsOpen}
                    issues={issues}
                    warnings={warnings}
                  />
                </div>
              </div>
            </EditorRunProvider>
          </SubjectIssuesContext.Provider>
        )}

        {/* `ready` gates the column, because `versions` is `[]` both before the
            load resolves AND forever after it fails — and its empty state says
            "no versions yet", which would be a flat falsehood printed next to
            the load-error banner. An unloaded page has no history to show, not
            an empty one. */}
        {historyOpen && ready && (
          <VersionHistoryPanel
            entries={entries}
            previewing={previewing}
            /* Non-null exactly while `previewLocked`: the column only renders
               once `ready`, so the reason's "loading" branch never reaches it. */
            locked={historyDisabledReason}
            onPreview={(version) => {
              setPreviewing(previewing === version ? null : version);
            }}
            pipelineName={pipelineName}
            onClone={onClone}
            onCompare={(version, other, returnFocus) => {
              setCompare({
                older: Math.min(version, other),
                newer: Math.max(version, other),
                returnFocus,
              });
            }}
            onClose={() => {
              closeHistory();
              // The button that had focus is gone with the column; hand focus to
              // the ⋯ menu that reopens it rather than dropping it on <body>.
              document.getElementById(moreActionsId)?.focus();
            }}
          />
        )}
        {compareColumn}
        {codeOpen && ready && previewedSummary === null && (
          <PipelineCodeColumn
            store={store}
            pipelineName={pipelineName}
            onClose={() => {
              setCodeOpen(false);
              codeButtonRef.current?.focus();
            }}
          />
        )}
        {triggersColumn !== null && (
          <PipelineTriggersColumn
            pipelineId={pipelineId}
            headId={head?.id ?? null}
            newBinding={newBinding}
            newReason={newReason}
            newRequest={triggersColumn.newRequest}
            returnFocusTo={triggerButtonRef}
            onClose={() => setTriggersColumn(null)}
            onDirtyChange={setTriggerFormDirty}
          />
        )}
        {connectionColumn !== null && (
          <ConnectionColumn
            key={connectionColumn.seq}
            request={connectionColumn.request}
            connections={connections}
            returnFocusTo={connectionColumnOpenerRef}
            onClose={() => setConnectionColumn(null)}
            onListed={setConnections}
            onSaved={(saved) =>
              // Replaced in place, so every picker on every node shows the edit;
              // added once, since a re-read may already have brought it in.
              setConnections((list) =>
                list.some((c) => c.id === saved.id)
                  ? list.map((c) => (c.id === saved.id ? saved : c))
                  : [...list, saved],
              )
            }
            onNotice={showCanvasMsg}
            onDirtyChange={setConnectionFormDirty}
          />
        )}
      </div>
      {confirmDialog}
    </section>
  );
}
