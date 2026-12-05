import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expectAccessibleNameContainsText } from '../../testing/accessibleName';
import { renderWithDataRouter, renderWithRouter } from '../../testing/renderWithRouter';
import { RUN_DETAIL_TAB_LABELS, RunDetailTabSchema } from './runDetailTabs';
import { activityRun } from '../../testing/activityRun';
import { answerConfirm } from '../../testing/confirmDialog';
import type {
  ActivityRun,
  EngineEvent,
  NodeRunStatus,
  PipelineVersion,
  Run,
  RunDetail,
  RunEvent,
  RunSummary,
} from '@autonomy-studio/shared';
import {
  CATALOG_VERSION,
  computeRunCost,
  docNodeIdOf,
  PipelineVersionSchema,
} from '@autonomy-studio/shared';
import { RunDetailPage } from './RunDetailPage';
import { FAILURE_BANNER_HOLD_MS } from './runFailure';
import { ACTIVITY_RUN_COLUMNS } from './activityRunsColumns';
import { attemptEvents } from './attemptActivity';
import { RERUN_HISTORY_LIMIT } from './RerunHistory';
import { projectRun } from './runProjection';
import { deriveNodeActivity, deriveRunLifecycle } from './runSummary';
import * as runsApi from '../../api/runs';
import { ApiError } from '../../api/client';
import * as hook from './useRunStream';
import type { RunStreamState } from './useRunStream';

vi.mock('../../api/runs', async (importActual) => ({
  ...(await importActual<typeof import('../../api/runs')>()),
  // #1083 — the paged envelope, not a bare array. `usePagedList` spreads
  // `page.items`, so a stale `[]` here throws inside the hook rather than
  // rendering an empty list.
  listRuns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  getRunDetail: vi.fn(),
  getRun: vi.fn(),
  getRunEvents: vi.fn().mockResolvedValue([]),
  rerunFromFailed: vi.fn(),
  rerunRun: vi.fn(),
  rerunFromActivity: vi.fn(),
  cancelRun: vi.fn(),
  /* Defaulted to `[]` rather than a bare `vi.fn()`, and listed HERE rather than
     left to fall through to the real module. An un-mocked member of this module
     reaches `fetch`, which jsdom cannot serve; the rejection lands inside an
     effect and vitest reports it as an unhandled error that fails the file
     BEFORE its assertions run. #897 was filed on a symptom that looked like
     this, but its cause was the rerun block's `beforeEach`; see there. A resolved
     default also means every existing test in this file keeps describing a run
     that owes no callback, which is what they all are. */
  listExternalWaits: vi.fn().mockResolvedValue([]),
  /* #1065, and the mount-effect reason above applies verbatim —
     `RunDiagnostics` reads this from a mount effect. `[]` is also the honest
     default for every existing test in this file: they all describe runs the
     reducer neutralized nothing on, so the section renders its "nothing to
     explain" hint and adds no `role="alert"` for their error assertions to trip
     over. */
  getRunDiagnostics: vi.fn().mockResolvedValue([]),
  // #1484 M2 — read from a mount effect, like `getRunDiagnostics`.
  getRunActivityRuns: vi
    .fn()
    .mockResolvedValue({ runId: 'r', basis: 'version', rows: [], groups: [] }),
  /* Mocked so an un-mocked write cannot reach `fetch`. NOT for the mount-effect
     reason above, which is specific to a member called from a MOUNT EFFECT:
     this one is only reachable from a click, so no other test in this file can
     trigger it. */
  completeExternalWait: vi.fn().mockResolvedValue(undefined),
}));
/* #1394 OR3 — the run graph reads the workspace's dataset NAMES from a mount
   effect, for its Copy cards; the mount-effect reason on `listExternalWaits`
   above applies verbatim. `[]` is honest for every test here: none of their docs
   has a Copy node. */
vi.mock('../../api/datasets', async (importActual) => ({
  ...(await importActual<typeof import('../../api/datasets')>()),
  listDatasets: vi.fn().mockResolvedValue([]),
}));
vi.mock('./useRunStream', async (importActual) => ({
  ...(await importActual<typeof import('./useRunStream')>()),
  useRunStream: vi.fn(),
}));

const getRunDetailMock = vi.mocked(runsApi.getRunDetail);
/** #1392 — the names R1 resolves beside the doc; most cases do not read them. */
const NAMES = {
  pipelineName: 'Test pipeline',
  triggerName: null,
  debug: false,
  triggeredByKind: 'editor',
  parentPipelineName: null,
  parentActivityId: null,
} as const;
const rerunFromFailedMock = vi.mocked(runsApi.rerunFromFailed);
const rerunRunMock = vi.mocked(runsApi.rerunRun);
const rerunFromActivityMock = vi.mocked(runsApi.rerunFromActivity);
const cancelRunMock = vi.mocked(runsApi.cancelRun);
const listExternalWaitsMock = vi.mocked(runsApi.listExternalWaits);
const completeExternalWaitMock = vi.mocked(runsApi.completeExternalWait);
const useRunStreamMock = vi.mocked(hook.useRunStream);

let seq = 0;
/** `at` pins the envelope `ts` — the append clock the #867 duration reads. */
function envelope(event: EngineEvent, at?: number): RunEvent {
  return {
    id: `evt_${seq}`,
    runId: event.runId,
    seq: seq++,
    type: event.type,
    payload: event,
    ts: at ?? seq,
  };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    ownerId: 'local',
    pipelineVersionId: 'pv_1',
    triggerId: 'trg_1',
    parentRunId: null,
    params: { greeting: 'hi' },
    status: 'running',
    leaseUntil: null,
    heartbeatAt: null,
    queuedAt: null,
    triggerContext: null,
    rerunOf: null,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    ...overrides,
  };
}

function version(overrides: Partial<PipelineVersion> = {}): PipelineVersion {
  // Parsed through the REAL schema, so a fixture cannot drift from the contract
  // the page actually receives.
  return PipelineVersionSchema.parse({
    id: 'pv_1',
    resourceId: 'res_1',
    pipelineId: 'pl_1',
    version: 1,
    params: [],
    outputs: [],
    nodes: [
      { id: 'greet', type: 'http_request', position: { x: 0, y: 0 }, config: {} },
      { id: 'never', type: 'http_request', position: { x: 240, y: 0 }, config: {} },
    ],
    edges: [{ id: 'e1', from: 'greet', to: 'never', on: 'failure' }],
    containers: [],
    catalogVersion: CATALOG_VERSION,
    createdAt: 1_700_000_000_000,
    ...overrides,
  });
}

/**
 * A doc whose only node is a `webhook`, optionally with a declared output
 * contract. Module-scope because two describes park a run on a callback — #900's
 * pending-callbacks list and #911's drawer outputs — and a second copy of this
 * would be a fixture that can drift from the first.
 */
const approvalDoc = (outputs?: unknown) =>
  version({
    nodes: [
      {
        id: 'approve',
        type: 'webhook',
        position: { x: 0, y: 0 },
        config:
          outputs === undefined
            ? { timeoutSeconds: '${600}' }
            : { timeoutSeconds: '${600}', outputs },
      },
    ],
    edges: [],
  });

function stream(overrides: Partial<RunStreamState> = {}): RunStreamState {
  // `replayComplete` defaults TRUE so a spec that does not care reads as a
  // normally-replayed stream; the specs that DO care set it explicitly.
  return { events: [], phase: 'live', error: undefined, replayComplete: true, ...overrides };
}

/** An activity run with nothing reported, as the read model writes one. */
function blankRow(key: string, nodeId: string, status: NodeRunStatus): ActivityRun {
  return activityRun({ key, nodeId, activityId: docNodeIdOf(nodeId), status });
}

/** The events that open an attempt's row: the server's `attemptOf` list. */
const ATTEMPT_OPENERS = new Set([
  'node.dispatched',
  'node.succeeded',
  'node.failed',
  'condition.evaluated',
  'switch.evaluated',
  'variable.set',
  'variable.append',
  'timer.waitScheduled',
  'externalWait.created',
  'call.started',
  'call.detached',
  'call.returned',
]);

/**
 * #1484 M2 — the activity runs the server would project from `events`
 * (`server/src/run/activity-runs.ts`, whose own tests pin the real projection).
 * Fixture data, kept small: a row per attempt from the first event naming it,
 * its status, times and error read through the per-attempt fold; and a `reused`
 * row per node a rerun copied. A skip is logged by no event, so a test that
 * needs one adds it (`skippedRow`).
 */
function activityRunsOf(events: readonly RunEvent[]): ActivityRun[] {
  const rows: ActivityRun[] = [];
  for (const ev of events) {
    const p = ev.payload as {
      attemptId?: string;
      nodeId?: string;
      callNodeId?: string;
      frontier?: string[];
    };
    if (ev.type === 'run.reseeded') {
      for (const id of p.frontier ?? []) {
        rows.push({ ...blankRow(`reused:${id}`, id, 'success'), reused: true });
      }
      continue;
    }
    const nodeId = p.callNodeId ?? p.nodeId;
    const attemptId = p.attemptId;
    if (!ATTEMPT_OPENERS.has(ev.type) || nodeId === undefined || attemptId === undefined) continue;
    if (rows.some((r) => r.attemptId === attemptId)) continue;
    const n = deriveNodeActivity(attemptEvents(events, attemptId)).find(
      (a) => a.nodeId === docNodeIdOf(nodeId),
    );
    const startedAt = n?.startedAtMs ?? null;
    const finishedAt = n?.endedAtMs ?? null;
    rows.push({
      // The server's rule: an attempt being retried is the failure it was.
      ...blankRow(
        attemptId,
        nodeId,
        n?.status === 'retry_pending' ? 'failure' : (n?.status ?? 'dispatched'),
      ),
      attemptId,
      attempt: 1,
      startedAt,
      finishedAt,
      durationMs:
        startedAt !== null && finishedAt !== null && finishedAt >= startedAt
          ? finishedAt - startedAt
          : null,
      error:
        n?.error === undefined
          ? null
          : {
              message: n.error,
              kind: n.failureKind ?? null,
              code: n.failureCode ?? null,
              connectionId: null,
            },
    });
  }
  return rows;
}

/** The read model's row for a node the run skipped. */
const skippedRow = (nodeId: string): ActivityRun => blankRow(`skip:${nodeId}:0`, nodeId, 'skipped');

/** The events the page's stream holds NOW: the latest `useRunStream` answer. */
function streamedEvents(): RunEvent[] {
  const last = useRunStreamMock.mock.results.at(-1);
  return last?.type === 'return' ? last.value.events : [];
}

/**
 * Answers the page's activity-runs reads from whatever the stream holds at the
 * time of the read, so a test that moves the stream on moves the rows with it,
 * as the server's re-read would. `extra` rows are appended to every answer.
 */
function serveActivityRuns(extra: ActivityRun[] = []) {
  vi.mocked(runsApi.getRunActivityRuns).mockImplementation(async (runId) => ({
    runId,
    basis: 'version',
    rows: [...activityRunsOf(streamedEvents()), ...extra],
    groups: [],
  }));
}

/** The activity runs section, by its heading. */
const activityRunsSection = () => screen.getByRole('region', { name: 'Activity runs' });

/** The activity-runs row whose button is named `name`, once the read has landed. */
async function activityRow(name: string): Promise<HTMLTableRowElement> {
  return (await screen.findByRole('button', { name })).closest('tr')!;
}

/** One cell of an activity-runs row, by its column. */
const cellOf = (row: HTMLTableRowElement, column: (typeof ACTIVITY_RUN_COLUMNS)[number]) =>
  row.cells[ACTIVITY_RUN_COLUMNS.indexOf(column)]!;

/** Opens the detail drawer on the activity run named `name` and returns its panel. */
async function openDrawer(name: string, index = 0): Promise<HTMLElement> {
  await screen.findAllByRole('button', { name });
  await userEvent.click(screen.getAllByRole('button', { name })[index]!);
  return screen.getByRole('region', { name: `Node ${name}` });
}

/** The run page's Graph tab panel, to query what the graph itself says. */
const graphPanel = () => within(screen.getByRole('tabpanel', { name: 'Graph' }));

/** The run's timeline: where the page's reconciled per-node record is listed. */
const timelineSection = () => screen.getByRole('region', { name: 'Timeline' });

beforeEach(() => {
  getRunDetailMock.mockResolvedValue({
    ...NAMES,
    run: run(),
    pipelineVersion: version(),
  });
  useRunStreamMock.mockReturnValue(stream());
  serveActivityRuns();
});
afterEach(() => vi.restoreAllMocks());

describe('RunDetailPage', () => {
  it('renders run metadata from the R1 read-model fetch', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(
      await screen.findByRole('heading', { level: 1, name: /^Test pipeline / }),
    ).toBeInTheDocument();
    expect(screen.getByText('{"greeting":"hi"}')).toBeInTheDocument();
  });

  /**
   * #1392 — the page leads with NAMES: the heading is the pipeline and the
   * version the run is bound to, the metadata links to the pipeline and the
   * trigger by name, and the run's own id stays available, short and copyable.
   */
  it('names the pipeline, version and trigger instead of showing their ids', async () => {
    getRunDetailMock.mockResolvedValue({
      run: run({ id: 'run_V1StGXR8_Z5jdHi6B-myT' }),
      pipelineVersion: version(),
      debug: false,
      pipelineName: 'Nightly load',
      triggerName: 'Every night',
      triggeredByKind: 'schedule',
      parentPipelineName: null,
      parentActivityId: null,
    });
    // `setup()` before render: it installs the clipboard jsdom lacks, and the
    // copy control is feature-detected at render.
    const user = userEvent.setup();
    renderWithRouter(<RunDetailPage runId="run_V1StGXR8_Z5jdHi6B-myT" />);

    expect(await screen.findByRole('heading', { name: 'Nightly load v1' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open v1 in the editor' })).toHaveAttribute(
      'href',
      // #1484 — the version this run is bound to, not the latest.
      '/author/pipelines/pl_1?version=1',
    );
    // #1484 M2 — the trigger's own runs, filtered.
    expect(screen.getByRole('link', { name: 'Every night' })).toHaveAttribute(
      'href',
      '/monitor/runs?trigger=trg_1',
    );
    expect(screen.getByText('Schedule')).toBeInTheDocument();
    expect(screen.queryByText('pv_1')).not.toBeInTheDocument();
    expect(screen.queryByText('trg_1')).not.toBeInTheDocument();
    // The run id: short on screen, whole in the tooltip and on the clipboard.
    const id = screen.getByText('Hi6B-myT');
    expect(id).toHaveAttribute('title', 'run_V1StGXR8_Z5jdHi6B-myT');
    await user.click(screen.getByRole('button', { name: 'Copy run id' }));
    expect(await navigator.clipboard.readText()).toBe('run_V1StGXR8_Z5jdHi6B-myT');
    expect(screen.getByText('Copied')).toBeInTheDocument();
  });

  it('keeps the pipeline-version id when the pipeline has no name to give', async () => {
    getRunDetailMock.mockResolvedValue({
      run: run(),
      pipelineVersion: version(),
      debug: false,
      pipelineName: null,
      triggerName: null,
      triggeredByKind: 'editor',
      parentPipelineName: null,
      parentActivityId: null,
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByText('pv_1')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Run run_1' })).toBeInTheDocument();
  });

  it('keeps the trigger id when the trigger has no name to give', async () => {
    getRunDetailMock.mockResolvedValue({
      run: run(),
      pipelineVersion: version(),
      debug: false,
      pipelineName: 'Nightly load',
      triggerName: null,
      triggeredByKind: 'schedule',
      parentPipelineName: null,
      parentActivityId: null,
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { name: 'Nightly load v1' });
    expect(screen.getByText('trg_1')).toBeInTheDocument();
  });

  // #1398 OR7 — the Graph tab holds the graph's place with a canvas skeleton.
  it('shows a canvas skeleton on the Graph tab while the pipeline graph loads', async () => {
    getRunDetailMock.mockReturnValue(new Promise(() => {}));
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');
    expect(
      await graphPanel().findByRole('status', { name: 'Loading the pipeline graph…' }),
    ).toHaveAttribute('aria-busy', 'true');
  });

  it('falls back to ids when the read-model will not resolve', async () => {
    getRunDetailMock.mockRejectedValue(new Error('gone'));
    vi.mocked(runsApi.getRun).mockResolvedValue(run());
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByText('pv_1')).toBeInTheDocument();
    expect(screen.getByText('trg_1')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Run run_1' })).toBeInTheDocument();
  });

  /**
   * #1239 — the page header's back control was the LAST `navigate()`-on-a-button
   * in `packages/web/src`'s run surface, so it alone could not be
   * middle-clicked, copied or opened in a new tab. Pinned by ROLE and `href`, so
   * a regression to a button reds here. Where the click LANDS is asserted in
   * `routes.test.tsx` against the real route table, per `renderWithRouter`'s own
   * rule that navigation belongs there; what this owns is that the control is an
   * anchor at all, and that it carries the class the chip depends on.
   *
   * No `expectAccessibleNameContainsText` here, deliberately. This control
   * carries no `aria-label`, so the helper returns immediately and would assert
   * nothing — and the property it exists to check is already pinned one line
   * up: querying by ROLE and NAME only matches if the accessible name IS the
   * visible text. The helper earns its keep on the run links below, whose names
   * `runLinkLabel` builds and can therefore drift from the DOM.
   */
  it('renders the back control as a link with a real href', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const back = await screen.findByRole('link', { name: '← All runs' });
    expect(back).toHaveAttribute('href', '/monitor/runs');
    expect(back).toHaveClass('page-back');
  });

  /**
   * U25 — the page had TWO answers for one node, and this is the one that read
   * as a lie: the fixture doc routes `greet --failure--> never`, so a run in
   * which `greet` succeeds leaves `never` skipped. The graph painted it grey;
   * the table had no row for it at all, which an operator reads as "the run
   * never got there".
   *
   * #1484 M2 — the Nodes table is gone; the reconciled per-node record now
   * feeds the timeline (and the graph and the cancel confirmation), so it is
   * read there. The activity runs are the server's rows, not this reconcile.
   */
  it('lists a routed-around node as `skipped` on the timeline, instead of omitting it', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            idempotent: true,
          }),
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            outputs: {},
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);

    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
    const skipped = (await within(timelineSection()).findByText('HTTP request 2')).closest('li')!;
    expect(skipped).toHaveTextContent(/— skipped/);
  });

  it('words the status for an operator rather than printing the engine’s identifier', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            idempotent: true,
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const row = await activityRow('HTTP request 1');
    // The engine calls this `dispatched`, which names the ENGINE's act. The
    // operator is asking what the NODE is doing.
    expect(within(row).getByText('running')).toBeInTheDocument();
    expect(within(row).queryByText('dispatched')).not.toBeInTheDocument();
  });

  /**
   * The reconciliation is GATED on a complete replay, and this is the case that
   * gate exists for. A projection of a half-replayed log holds nodes the run has
   * in fact moved past, so letting it win would overwrite live rows with
   * `pending` — the same falsehood the ticket closes, arriving from the other
   * side. Mid-replay the doc-free fold stands alone.
   *
   * #1484 M2 — read on the timeline, which lists the reconciled record now
   * that the Nodes table is gone.
   */
  it('does not let a HALF-REPLAYED projection mint rows or overrule the fold', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        phase: 'replaying',
        replayComplete: false,
        events: [
          envelope({
            type: 'timer.waitScheduled',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            dueAt: 1_700_000_000_000,
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);

    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    // The parked node is the fold's, and it says WHICH alarm — one word
    // ("waiting") could not tell a timer from an awaited inbound callback…
    expect(within(timeline).getByText('HTTP request 1')).toBeInTheDocument();
    expect(within(timeline).getByText(/^waiting \(timer\)/)).toBeInTheDocument();
    // …and no row was minted for the node the projection would have seeded.
    expect(within(timeline).queryByText('HTTP request 2')).not.toBeInTheDocument();
  });

  it('shows empty activity/event states with no events', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByText('No activity has run yet.')).toBeInTheDocument();
    expect(screen.getByText(/No events yet/i)).toBeInTheDocument();
  });

  it('lights up nodes and lists events from the live stream', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            idempotent: true,
          }),
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            outputs: {},
          }),
          envelope({ type: 'run.finished', runId: 'run_1', outcome: 'success' }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);

    // The activity runs show the node lit green.
    expect(within(await activityRow('HTTP request 1')).getByText('success')).toBeInTheDocument();

    // The run's derived lifecycle overrides the (running) REST status.
    expect(screen.getByRole('heading', { level: 1, name: 'Test pipeline v1' })).toBeInTheDocument();
    const hint = screen.getByText('● live').closest('dd')!;
    expect(within(hint).getByText('success')).toBeInTheDocument();

    // Event feed lists each event type.
    expect(screen.getByText('run.finished')).toBeInTheDocument();
  });

  it('caps the event feed to the most recent rows on a chatty run', async () => {
    const many: RunEvent[] = Array.from({ length: 501 }, (_, i) =>
      envelope({ type: 'node.output', runId: 'run_1', nodeId: 'a', name: `chunk${i}`, value: i }),
    );
    useRunStreamMock.mockReturnValue(stream({ events: many }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByText(/most recent 500 of 501 events/i)).toBeInTheDocument();
    // The oldest event's row is dropped; the newest is kept (glosses are unique).
    expect(screen.queryByText('node=a name=chunk0')).not.toBeInTheDocument();
    expect(screen.getByText('node=a name=chunk500')).toBeInTheDocument();
  });

  /* The three specs below assert what the PAGE decides: whether an overlay is
     available, and what it says when it is not. They deliberately do NOT assert
     node contents — jsdom measures every element as zero and React Flow's
     `onlyRenderVisibleElements` culls against that, so nothing inside the canvas
     is in the DOM here. The node/edge construction is unit-tested for real in
     `runFlow.test.ts`, and the RENDERED result in `e2e/run-overlay.spec.ts`. */

  it('U11 — mounts the graph and projects the run once the stream has replayed', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        phase: 'closed',
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByTestId('run-canvas')).toBeInTheDocument();
    // Projected: no "why not" line is shown.
    expect(screen.queryByText(/cannot be projected|Loading this run/i)).not.toBeInTheDocument();
  });

  it('U11 — withholds the overlay while the stream is still replaying, and says so', async () => {
    // The engine seeds no nodes until `run.started` folds, so projecting
    // mid-replay would draw a finished run as one where nothing ran.
    useRunStreamMock.mockReturnValue(
      stream({ phase: 'replaying', events: [], replayComplete: false }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByTestId('run-canvas')).toBeInTheDocument();
    expect(graphPanel().getByText(/Loading this run’s history/i)).toBeInTheDocument();
  });

  it('U11 — refuses to project a log the stream CLOSED before finishing, and says why', async () => {
    // `closed` is set by any orderly close, including one mid-replay. Reading it
    // as "the log is complete" would present a TRUNCATED log as authoritative —
    // a finished run drawn with one node stuck dispatched and the rest pending,
    // indistinguishable from the truth.
    useRunStreamMock.mockReturnValue(
      stream({
        phase: 'closed',
        replayComplete: false,
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByTestId('run-canvas')).toBeInTheDocument();
    expect(
      graphPanel().getByText(/ended before this run’s history finished loading/i),
    ).toBeInTheDocument();
  });

  it('U11 — KEEPS the overlay when the socket errors AFTER a complete replay', async () => {
    // The error path preserves `events`, so the log in hand is still the whole
    // run as of the last frame. Discarding a valid projection over a connection
    // that has merely stopped delivering new frames loses a correct picture; the
    // stream error is reported separately, as its own alert.
    useRunStreamMock.mockReturnValue(
      stream({
        phase: 'error',
        error: 'socket closed',
        replayComplete: true,
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByTestId('run-canvas')).toBeInTheDocument();
    expect(screen.queryByText(/cannot be projected/i)).not.toBeInTheDocument();
    // …and the connection problem is still reported.
    expect(screen.getByText('socket closed')).toBeInTheDocument();
  });

  it('U11 — says the overlay is unavailable when the stream errored BEFORE replaying', async () => {
    // R1 carries no `events`, so an overlay that never got a replay has no
    // source at all. Stated on screen rather than drawn as an all-blank graph.
    useRunStreamMock.mockReturnValue(
      stream({ phase: 'error', error: 'socket closed', replayComplete: false }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByTestId('run-canvas')).toBeInTheDocument();
    expect(graphPanel().getByText(/event stream is unavailable/i)).toBeInTheDocument();
  });

  it('U11 — a doc that will not resolve costs the OVERLAY, not the run’s metadata', async () => {
    // R1 resolves the run and its doc together, so a 409 on the doc must not
    // take the metadata, activity runs and feed with it — a run whose graph is
    // gone is exactly when those matter most.
    getRunDetailMock.mockRejectedValue(new Error('pipeline version not found'));
    const getRunMock = vi.mocked(runsApi.getRun);
    getRunMock.mockResolvedValue(run());

    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');

    expect(await screen.findByText('pv_1')).toBeInTheDocument();
    expect(screen.getByText('{"greeting":"hi"}')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/no node overlay/i);
    expect(screen.queryByTestId('run-canvas')).not.toBeInTheDocument();
  });

  /**
   * #870 — the run header, one level up from U25's per-node record.
   *
   * The park events used here are the same ones the reducer folds, so these
   * assert the RENDERED word against a real log rather than against a
   * hand-built status.
   */
  describe('#870 — the run header says WHY a parked run is parked', () => {
    /* Scoped to the HEADER pill. The activity runs word their parks through
       `nodeStatusLabel` and lands on the same string for the same alarm, so an
       unscoped `findByText('waiting (timer)')` matches both and throws — which
       is itself a small proof that the two vocabularies now agree.

       #894 — this awaits the pill SAYING `text`, and used to await `/./`: any
       non-empty pill. That was the flake, and not the timeout it was filed as.
       The pill renders unconditionally (there is no loading early-return), so on
       the first synchronous frame it reads whatever the DOC-FREE fold makes of
       the log — `running` for a stale-alarm park, `pending` for an empty log —
       and testing-library runs its check callback synchronously before
       installing any observer. So `/./` resolved on that first frame and the
       `toHaveTextContent` after it ran ONCE, with no retry, racing
       `getRunDetail`'s resolution through a single macrotask drain. Under suite
       contention that drain lost.

       The matcher is a substring test rather than an exact one so that it keeps
       the semantics of the `toHaveTextContent` calls beside it — which STAY,
       and are not folded into this query. The two have different jobs: the
       query decides when to stop waiting, the assertion decides whether the
       answer is right. Collapsing them reads tidier and is how the first draft
       of this fix went vacuous — with the text checked only inside the query,
       reinstating the old `/./` left NOTHING asserting the text, so the
       regression test below passed against the very defect it pins. */
    const headerPill = (text: string) =>
      screen.findByText((content) => content.includes(text), {
        selector: '.run-header .run-status',
      });

    const parked = (reason: 'waiting_timer' | 'waiting_external') => [
      envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
      envelope({ type: 'run.waiting', runId: 'run_1', reason }),
    ];

    it('reads `waiting (timer)`, not a bare `waiting`', async () => {
      useRunStreamMock.mockReturnValue(stream({ events: parked('waiting_timer') }));
      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect(await headerPill('waiting (timer)')).toHaveTextContent('waiting (timer)');
      expect(screen.queryByText('waiting')).not.toBeInTheDocument();
    });

    it('reads `waiting (callback)` for an inbound external wait', async () => {
      useRunStreamMock.mockReturnValue(stream({ events: parked('waiting_external') }));
      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect(await headerPill('waiting (callback)')).toHaveTextContent('waiting (callback)');
    });

    /**
     * The reason survives the loss of the doc. This is the case the doc-free
     * fold exists for, and the one where a parked run most needs reading — so
     * it must not be the case that loses the answer.
     */
    it('still says why when the pipeline version will not resolve', async () => {
      getRunDetailMock.mockRejectedValue(new Error('pipeline version not found'));
      vi.mocked(runsApi.getRun).mockResolvedValue(run({ status: 'waiting' }));
      useRunStreamMock.mockReturnValue(stream({ events: parked('waiting_timer') }));

      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect(await headerPill('waiting (timer)')).toHaveTextContent('waiting (timer)');
    });

    /**
     * The row is the fallback while no lifecycle event has landed, and it must
     * survive a fully-loaded page. A `queued` run has a version, a doc and a
     * ready projection — and an EMPTY event log, because admission has not
     * driven it yet.
     */
    it('shows a `queued` row through the shared vocabulary, with a doc loaded', async () => {
      getRunDetailMock.mockResolvedValue({
        ...NAMES,
        run: run({ status: 'queued' }),
        pipelineVersion: version(),
      });
      useRunStreamMock.mockReturnValue(stream({ events: [] }));

      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect(await headerPill('queued (slot)')).toHaveTextContent('queued (slot)');
      expect(screen.queryByText('pending')).not.toBeInTheDocument();
    });

    /**
     * WHY A TERMINAL IS THE FOLD'S ANSWER AND THE PARK IS THE ENGINE'S — both
     * halves pinned as facts about the reducer, so neither is a comment nobody
     * can check.
     *
     * The doc here is a single `wait` node, which makes both a real park and a
     * possible terminal expressible in one fixture. The page's own two-node
     * `version()` cannot express the terminal half: `run.finished` on a run
     * whose nodes are not all terminal is an IMPOSSIBLE event the reducer
     * rejects outright, and an earlier draft of this test measured exactly that
     * rejection and generalised it into a false claim that the reducer never
     * folds terminals at all. It does.
     */
    describe('the split of authority', () => {
      const waitDoc = () =>
        version({
          nodes: [
            { id: 'hold', type: 'wait', position: { x: 0, y: 0 }, config: { seconds: '${1}' } },
          ],
          edges: [],
        });
      const startEv = () =>
        envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} });
      const scheduleEv = () =>
        envelope({
          type: 'timer.waitScheduled',
          runId: 'run_1',
          nodeId: 'hold',
          attemptId: 'hold#0',
          dueAt: 9_999_999_999_999,
        });
      const parkEv = () =>
        envelope({ type: 'run.waiting', runId: 'run_1', reason: 'waiting_timer' });

      /**
       * A terminal arriving on a PARKED run is not folded by the reducer at all
       * — its top-level guard admits only unpark events on a non-`running` run
       * — so the projection stays `waiting` while `terminalFactFromLog` and the
       * runs-list row both say `failure`. The fold reads terminals through the
       * same `terminalStatusOf` the server does, so it agrees with the row.
       */
      it('reports a terminal on a parked run, which its PROJECTION does not', async () => {
        const events = [startEv(), scheduleEv(), parkEv()];
        const terminated = [
          ...events,
          envelope({ type: 'run.finished', runId: 'run_1', outcome: 'failure' }),
        ];
        getRunDetailMock.mockResolvedValue({
          ...NAMES,
          run: run(),
          pipelineVersion: waitDoc(),
        });
        useRunStreamMock.mockReturnValue(stream({ events: terminated }));
        renderWithRouter(<RunDetailPage runId="run_1" />);

        expect(await headerPill('failure')).toHaveTextContent('failure');
        // The projection this page holds for the same log is still parked.
        const projected = projectRun(waitDoc(), terminated);
        expect(projected.ok && projected.state.status).toBe('waiting');
      });

      /**
       * THE OTHER DIRECTION, and the reason the park is NOT the fold's. The
       * reducer un-parks only when the parked node is still at the attempt the
       * alarm names; a redelivered or superseded `timer.due` no-ops and the run
       * stays parked. The doc-free fold has no node state, so it un-parks on
       * any of them — and the ROW stays `waiting`, so trusting the fold here
       * would put this header at odds with the runs list.
       */
      it('stays parked on a STALE timer.due, as the engine does — not un-parked as the fold would', async () => {
        const events = [
          startEv(),
          scheduleEv(),
          parkEv(),
          envelope({
            type: 'timer.due',
            runId: 'run_1',
            nodeId: 'hold',
            previousAttemptId: 'hold#99',
          }),
        ];
        getRunDetailMock.mockResolvedValue({
          ...NAMES,
          run: run(),
          pipelineVersion: waitDoc(),
        });
        useRunStreamMock.mockReturnValue(stream({ events }));
        renderWithRouter(<RunDetailPage runId="run_1" />);

        expect(await headerPill('waiting (timer)')).toHaveTextContent('waiting (timer)');
        // The doc-free fold, left to itself, would have said `running` here.
        expect(deriveRunLifecycle(events)).toEqual({
          status: 'running',
          waitingReason: null,
          cancelRequested: false,
        });
      });

      /**
       * #894 — the regression pin for the flake, and for its whole class.
       *
       * The case above is the one that flaked, and the mechanism was never the
       * timeout it was filed as: the pill renders unconditionally, so it is
       * ALREADY on screen holding the fold's `running` before `getRunDetail`
       * resolves. A query that waits for "a pill" rather than for "the pill
       * saying X" therefore settles on that first frame, leaving the assertion
       * after it a single macrotask in which to become right — which is what
       * lost under four-worker contention.
       *
       * Here the detail is held open past that drain deliberately, so a query
       * with that defect cannot pass by luck the way it did in isolation. The
       * first frame is pinned as the fold's word precisely so that the wait
       * after it is load-bearing rather than decorative.
       */
      it('waits for what the pill SAYS, not merely for a pill — the doc can land late', async () => {
        const events = [
          startEv(),
          scheduleEv(),
          parkEv(),
          envelope({
            type: 'timer.due',
            runId: 'run_1',
            nodeId: 'hold',
            previousAttemptId: 'hold#99',
          }),
        ];
        /* A TIMER, not a promise resolved inline. Resolving inline still lets
           the microtask queue drain during the very `await` below, so the doc
           lands in time even for a query that never really waited — which is
           exactly how the flake hid in isolation and only surfaced under
           contention. Landing it a macrotask out reproduces the losing side
           deterministically, so this test can actually fail. */
        getRunDetailMock.mockReturnValue(
          new Promise<RunDetail>((resolve) =>
            setTimeout(() => resolve({ ...NAMES, run: run(), pipelineVersion: waitDoc() }), 50),
          ),
        );
        useRunStreamMock.mockReturnValue(stream({ events }));

        renderWithRouter(<RunDetailPage runId="run_1" />);

        expect(document.querySelector('.run-header .run-status')?.textContent).toBe('running');
        expect(await headerPill('waiting (timer)')).toHaveTextContent('waiting (timer)');
      });

      /**
       * A MATCHING alarm un-parks both, so the header advances.
       *
       * #894 — the fold and the reducer AGREE on `running` here, which is the
       * whole point of the case and also why the pill ALONE cannot witness it:
       * `running` is what the doc-free first frame says too, so awaiting it
       * would pass even if the detail never resolved. The wait on the version
       * id is the gate — it renders only once `getRunDetail` has landed — so
       * what is asserted is the doc-aware answer rather than the fold's. The
       * STALE case above is where the two diverge, and is the discriminating
       * half of the pair.
       */
      it('un-parks on a matching timer.due', async () => {
        const events = [
          startEv(),
          scheduleEv(),
          parkEv(),
          envelope({
            type: 'timer.due',
            runId: 'run_1',
            nodeId: 'hold',
            previousAttemptId: 'hold#0',
          }),
        ];
        getRunDetailMock.mockResolvedValue({
          ...NAMES,
          run: run(),
          pipelineVersion: waitDoc(),
        });
        useRunStreamMock.mockReturnValue(stream({ events }));
        renderWithRouter(<RunDetailPage runId="run_1" />);

        await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
        expect(await headerPill('running')).toHaveTextContent('running');
      });
    });
  });

  it('U11 — only when the plain run read ALSO fails is the page empty', async () => {
    getRunDetailMock.mockRejectedValue(new Error('detail exploded'));
    vi.mocked(runsApi.getRun).mockRejectedValue(new Error('run gone'));

    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('detail exploded');
  });

  it('surfaces a stream error', async () => {
    useRunStreamMock.mockReturnValue(
      stream({ phase: 'error', error: 'run not found or not accessible' }),
    );
    renderWithRouter(<RunDetailPage runId="run_x" />);
    expect(await screen.findByText(/not found or not accessible/i)).toBeInTheDocument();
  });
});

describe('RunDetailPage — U24 the failure class and the activity run drawer', () => {
  /** A run whose `greet` node failed with a full F0 class. */
  function failedStream(overrides: Partial<EngineEvent & { kind: string }> = {}) {
    return stream({
      events: [
        envelope({
          type: 'node.dispatched',
          runId: 'run_1',
          nodeId: 'greet',
          attemptId: 'greet#0',
          idempotent: true,
        }),
        envelope({ type: 'node.output', runId: 'run_1', nodeId: 'greet', name: 'chunk', value: 1 }),
        envelope({
          type: 'node.failed',
          runId: 'run_1',
          nodeId: 'greet',
          attemptId: 'greet#0',
          error: 'boom',
          kind: 'transient',
          code: 'rate_limit',
          ...overrides,
        } as EngineEvent),
      ],
    });
  }

  it('names the failure CLASS in the activity runs, not just the message', async () => {
    useRunStreamMock.mockReturnValue(failedStream());
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(cellOf(await activityRow('HTTP request 1'), 'Error')).toHaveTextContent(
      'boom (transient · rate_limit)',
    );
  });

  it("opens a failed activity run on its Error, with that attempt's streamed lines under Logs", async () => {
    useRunStreamMock.mockReturnValue(failedStream());
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await openDrawer('HTTP request 1');
    expect(screen.getByRole('tab', { name: 'Error' })).toHaveAttribute('aria-selected', 'true');
    expect(
      within(screen.getByRole('region', { name: /^Node / })).getByRole('tabpanel'),
    ).toHaveTextContent('boom');
    await userEvent.click(screen.getByRole('tab', { name: 'Logs' }));
    const lines = within(screen.getByRole('region', { name: /^Node / }))
      .getByRole('tabpanel')
      .querySelectorAll('.node-logs tbody tr');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent('chunk1');
  });

  it('opens the drawer for the activity run clicked, and closes it again', async () => {
    useRunStreamMock.mockReturnValue(failedStream());
    const user = userEvent.setup();
    renderWithRouter(<RunDetailPage runId="run_1" />);

    expect(screen.queryByRole('region', { name: /Node HTTP request 1/ })).not.toBeInTheDocument();

    const panel = await openDrawer('HTTP request 1');
    // The class the table compresses into one line, spelled out as fields.
    expect(within(panel).getByText('transient')).toBeInTheDocument();
    expect(within(panel).getByText('rate_limit')).toBeInTheDocument();
    expect(within(panel).getByText('boom')).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: /Node HTTP request 1/ })).not.toBeInTheDocument();
  });

  /**
   * #882 — the activity runs and the drawer name a node the way the GRAPH beside
   * them does.
   *
   * The graph has said `HTTP request 1` since #878 while these two said
   * `n_7c44a16f-98f1-4958-…`, so an operator reading "HTTP request 1 failed" off
   * the picture could not find that row in the table directly underneath it, and
   * could not search for it either. One view, two vocabularies — the exact defect
   * #878 exists to prevent, arriving inside the view it was built for.
   *
   * The raw id is KEPT, beside the name rather than instead of it. It is the only
   * string that matches the `${nodes.<id>.output.…}` expressions in the doc and
   * the ids in the raw event feed further down this same page, so a straight swap
   * would close one lookup by breaking another.
   *
   * It sits OUTSIDE the disclosure button on purpose: text inside a button
   * becomes part of its accessible name, and `HTTP request 1 n_7c44a16f-98f1-…`
   * is what a screen reader would then have to read out on every row. Outside, the
   * button's visible label and its accessible name are the same string, and the id
   * is still on screen to copy. (Both shapes satisfy WCAG 2.5.3, which asks only
   * that the accessible name CONTAIN the visible label — so the SC does not decide
   * this; the uuid-per-row readout does.)
   */
  describe('#882 — the activity runs and the drawer name a node, not an id', () => {
    it('names the row by its activity, and keeps the raw id on it', async () => {
      useRunStreamMock.mockReturnValue(failedStream());
      renderWithRouter(<RunDetailPage runId="run_1" />);

      // The name is the button — the thing the graph says and the operator reads.
      const button = await screen.findByRole('button', { name: 'HTTP request 1' });
      // …and the id is still THERE, on the cell's title (the activity runs'
      // convention, shared with the timeline), just not the label.
      expect(button.closest('td')).toHaveAttribute('title', 'greet');
      expect(button).not.toHaveAccessibleName(/greet/);
    });

    it('falls back to the raw id when the pipeline version will not resolve', async () => {
      /* The doc is the ONLY source of a name, and this page is built to keep
         working without it (U11). So the honest fallback is the id it has always
         shown — never an invented placeholder, which would be a THIRD name for
         the same node. */
      getRunDetailMock.mockRejectedValue(new Error('pipeline version not found'));
      vi.mocked(runsApi.getRun).mockResolvedValue(run());
      useRunStreamMock.mockReturnValue(failedStream());

      renderWithRouter(<RunDetailPage runId="run_1" />);

      expect(await screen.findByRole('button', { name: 'greet' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'HTTP request 1' })).not.toBeInTheDocument();
    });

    /* #1484 M2 — on the TIMELINE, which still lists the fold's rows. The activity
       runs resolve a literal doc id exactly before stripping an instance key (the
       server's `resolve`), so a literal `x@2` names its row there. */
    it('falls back to the raw id for a timeline row the bound doc does not name', async () => {
      /* The rows come from the RUN, the names from the DOC, and the two lists are
         not the same list. The fixture is the case that is actually REACHABLE,
         which is narrower than "the doc changed": a rerun cannot produce one
         (`reseed` pins the run's own immutable `pipelineVersionId`). What can is
         the instance-key fold — `deriveNodeActivity` folds `x@2` onto `x`, and a
         doc whose LITERAL node id is `x@2` is folded with it, so a doc carrying
         `x@2` and no `x` yields a row `x` that no doc node names.

         Left as `x`, therefore: the fold key, which is what the event feed is
         keyed on. Never an invented placeholder — `nameOf` returning something
         readable-but-false here is the defect, not the fallback. */
      getRunDetailMock.mockResolvedValue({
        ...NAMES,
        run: run(),
        pipelineVersion: version({
          nodes: [{ id: 'x@2', type: 'http_request', position: { x: 0, y: 0 }, config: {} }],
          edges: [],
        }),
      });
      useRunStreamMock.mockReturnValue(
        stream({
          events: [
            envelope(
              {
                type: 'node.dispatched',
                runId: 'run_1',
                nodeId: 'x@2',
                attemptId: 'x@2#0',
                idempotent: true,
              },
              1_000,
            ),
            // Settled, so the timeline has a measured span to place it by.
            envelope(
              {
                type: 'node.succeeded',
                runId: 'run_1',
                nodeId: 'x@2',
                attemptId: 'x@2#0',
                outputs: {},
              },
              2_000,
            ),
          ],
        }),
      );

      renderWithRouter(<RunDetailPage runId="run_1" />);
      await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
      // The FOLD key, not the doc id — `x@2`'s events land on row `x`, which
      // `activityLabels` (keyed on `x@2`) cannot name.
      const timeline = await screen.findByRole('region', { name: 'Timeline' });
      expect(within(timeline).getByText('x')).toHaveAttribute('title', 'x');
      expect(within(timeline).queryByText('HTTP request 1')).not.toBeInTheDocument();
    });

    it('names the drawer by the activity, with the id inside it', async () => {
      useRunStreamMock.mockReturnValue(failedStream());
      renderWithRouter(<RunDetailPage runId="run_1" />);

      const panel = await openDrawer('HTTP request 1');
      // The id the panel's `${nodes.<id>…}` expressions and the event feed use.
      expect(within(panel).getByText('greet')).toBeInTheDocument();
    });
  });

  it('shows a succeeded node’s DECLARED outputs — the thing nothing rendered before', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            idempotent: true,
          }),
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            outputs: { body: 'hello', status: 200 },
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(panel.querySelector('#node-detail-output-values')?.textContent).toBe(
      JSON.stringify(JSON.parse('{"body":"hello","status":200}'), null, 2),
    );
  });

  it('states the ABSENCE of a class rather than inventing one', async () => {
    // An expired external wait fails the node off its own alarm — there is no
    // `node.failed` behind it, so there is no kind to show.
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'externalWait.created',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            dueAt: 5,
          }),
          envelope({
            type: 'externalWait.expired',
            runId: 'run_1',
            nodeId: 'greet',
            previousAttemptId: 'greet#0',
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText(/without a machine-readable class/i)).toBeInTheDocument();
  });

  /* #1484 M2 — rewritten. The old drill-in showed a node's fold, where items
     keyed `id@n` collapse most-recent-wins, so it named the key the result came
     from and warned it was one of many. An activity run IS one item's attempt:
     the row carries its instance key, and the drawer drops the collapse caveat. */
  it('keeps the instance KEY on the row, and shows that one item without the collapse caveat', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet@1',
            attemptId: 'greet@1#0',
            idempotent: true,
          }),
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet@1',
            attemptId: 'greet@1#0',
            outputs: { body: 'one item' },
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const row = await activityRow('HTTP request 1');
    expect(cellOf(row, 'Activity')).toHaveAttribute('title', 'greet@1');
    const panel = await openDrawer('HTTP request 1');
    expect(panel.querySelector('#node-detail-output-values')?.textContent).toBe(
      JSON.stringify(JSON.parse('{"body":"one item"}'), null, 2),
    );
    expect(within(panel).queryByText(/fold onto the one node you drew/i)).not.toBeInTheDocument();
  });

  it('the event feed names the failure class too', async () => {
    useRunStreamMock.mockReturnValue(failedStream());
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(
      await screen.findByText('node=greet error=boom kind=transient code=rate_limit'),
    ).toBeInTheDocument();
  });
});

/**
 * #911 — the drawer's Outputs section, on a node whose success event is NOT
 * `node.succeeded`.
 *
 * Pinned HERE as well as in `runSummary.test.ts` because the fold and the gate
 * are two halves of one behaviour and each is green without the other — the fold
 * tests would all still pass if `NodeActivityPanel` re-gated the section. The
 * existing panel test above covers the SUCCEEDED case; these cover the three
 * arms the section's gate can take (a value, an empty result, no result), on the
 * lifecycle that has none of them.
 */
describe('RunDetailPage — a parked node’s outputs reach the drawer (#911)', () => {
  const park = () => [
    envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
    envelope({
      type: 'externalWait.created',
      runId: 'run_1',
      nodeId: 'approve',
      attemptId: 'approve#0',
      dueAt: 9_999_999_999_999,
    }),
  ];

  /** The park, then its callback. `outputs` omitted entirely = the pre-A16 shape. */
  const completed = (outputs?: Record<string, unknown>) =>
    stream({
      events: [
        ...park(),
        envelope({
          type: 'externalWait.completed',
          runId: 'run_1',
          nodeId: 'approve',
          previousAttemptId: 'approve#0',
          outputs,
        }),
      ],
    });

  const openPanel = () => openDrawer('Webhook (external wait) 1');

  beforeEach(() => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run(),
      pipelineVersion: approvalDoc([{ name: 'decision', type: 'string' }]),
    });
  });

  it('shows the callback payload the completion carried', async () => {
    useRunStreamMock.mockReturnValue(completed({ decision: 'approved in-app' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const panel = await openPanel();
    expect(within(panel).getByRole('heading', { name: 'Outputs' })).toBeInTheDocument();
    expect(panel.querySelector('#node-detail-output-values')?.textContent).toBe(
      JSON.stringify(JSON.parse('{"decision":"approved in-app"}'), null, 2),
    );
  });

  it('says a completion carrying nothing RECORDED nothing — without claiming the node declared nothing', async () => {
    // The pre-A16 shape, and the reason the empty-set copy may not talk about
    // the contract: this doc DOES declare `decision`. "Nothing was recorded" is
    // an answer; a missing section is the absence of one, indistinguishable from
    // a node that never finished.
    useRunStreamMock.mockReturnValue(completed());
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const panel = await openPanel();
    expect(within(panel).getByRole('heading', { name: 'Outputs' })).toBeInTheDocument();
    expect(within(panel).getByText('No output values were recorded.')).toBeInTheDocument();
    expect(within(panel).queryByText(/declared no outputs/)).not.toBeInTheDocument();
  });

  it('omits the section entirely while the node is still PARKED — no result is on record yet', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: park() }));
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const panel = await openPanel();
    // `hidden`: absent from EVERY tab, not merely from the one open (#1484 M2).
    expect(
      within(panel).queryByRole('heading', { name: 'Outputs', hidden: true }),
    ).not.toBeInTheDocument();
  });
});

describe('RunDetailPage — a rerun’s COPIED frontier is named as copied (#918 / RS6)', () => {
  /**
   * The reducer writes a copied node `{status:'success', attempts:0}` — byte
   * for byte an executed success — so before this the monitor presented R1's
   * result as R2's work, with no Outputs section to read it in. RS6 asks the
   * MONITOR to distinguish the two, which is why the activity-runs row is
   * asserted here and not only the drawer: a distinction you have to click to
   * find does not meet it.
   *
   * The fixture doc's `greet` is the frontier node; `never` is downstream and
   * un-run, so it also pins the negative — a node the reseed did NOT copy must
   * make no claim about a source run.
   */
  /* `rerunOf` on `run.started` is LOAD-BEARING, not decoration. It is what
     makes the reducer DEFER dispatch, leaving the un-progressed run the reseed
     needs; without it the walk marks `greet` `ready` on the first settle, the
     `progressed` impossible-log guard then refuses the reseed outright, and
     `reconcileNodeActivity` overrides the folded `success` with `ready`. That
     is a fixture the pure fold cannot detect (it has no reducer), and it fails
     here — which is the reason this pair of tests runs through the real page. */
  const reseeded = () =>
    stream({
      events: [
        envelope({
          type: 'run.started',
          runId: 'run_1',
          pipelineVersionId: 'pv_1',
          params: {},
          rerunOf: 'run_source',
        }),
        envelope({
          type: 'run.reseeded',
          runId: 'run_1',
          sourceRunId: 'run_source',
          frontier: ['greet'],
          copiedOutputs: { greet: { status: 200 } },
          copiedContainers: {},
        }),
      ],
    });

  it('says “reused” on the activity run, without a click', async () => {
    useRunStreamMock.mockReturnValue(reseeded());
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const copied = cellOf(await activityRow('HTTP request 1'), 'Status');
    expect(copied).toHaveTextContent('reused');
    expect(copied).not.toHaveTextContent('success');
  });

  it('shows the copied outputs in the drawer, attributed to the run that computed them', async () => {
    useRunStreamMock.mockReturnValue(reseeded());
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const panel = await openDrawer('HTTP request 1');

    // The defect itself: before #918 there was no Outputs section at all here,
    // over a value `${nodes.greet.output.status}` resolves against downstream.
    expect(within(panel).getByText('Outputs')).toBeInTheDocument();
    expect(panel.querySelector('#node-detail-output-values')?.textContent).toBe(
      JSON.stringify(JSON.parse('{"status":200}'), null, 2),
    );
    expect(within(panel).getByText(/reused its result from run/)).toBeInTheDocument();
    expect(within(panel).getByText('run_source')).toBeInTheDocument();

    /* The duration sentence has to bend for this row too. A copied node has no
       span and 0 attempts, so it lands on the "has not started" arm — a
       sentence that contradicts the `success` badge and the outputs directly
       above it. */
    expect(
      within(panel).getByText(/not executed in this run, so there is no span to measure/),
    ).toBeInTheDocument();
    expect(within(panel).queryByText(/has not started/)).not.toBeInTheDocument();
  });

  it('claims nothing about a source run for a node the reseed did not copy', async () => {
    useRunStreamMock.mockReturnValue(reseeded());
    /* `never` has no event of its own; the read model lists it as a skip.
       Asserted as what the operator sees rather than as `copiedFromRunId ===
       undefined`, which would pass whether or not the field existed at all (an
       absent key and an `undefined` one compare equal), i.e. it could not fail. */
    serveActivityRuns([skippedRow('never')]);
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const skipped = cellOf(await activityRow('HTTP request 2'), 'Status');
    expect(skipped).toHaveTextContent('skipped');
    expect(skipped).not.toHaveTextContent('reused');

    const panel = await openDrawer('HTTP request 2');
    expect(within(panel).queryByText(/reused its result from run/)).not.toBeInTheDocument();
    /* `never` is downstream of a failure edge the copied `greet` did not take,
       so the reseed leaves it SKIPPED rather than merely unstarted (#1008). */
    expect(
      within(panel).getByText(/routed around, so it was never going to run/i),
    ).toBeInTheDocument();
  });
});

describe('RunDetailPage — U24 the states a single well-formed failure does not cover', () => {
  it('a failed CALL node gets a Failure section, though it has no message of its own', async () => {
    // Gating the section on `error` hid it entirely for a call node: the child
    // run's verdict is the failure, and there is no message to quote.
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'call.returned',
            runId: 'run_1',
            callNodeId: 'greet',
            attemptId: 'greet#0',
            childRunId: 'run_child',
            childOutcome: 'failure',
            outputs: {},
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText(/reports another run/i)).toBeInTheDocument();
  });

  it('#796 — a REFUSED call node quotes its refusal reason in the Failure section', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'call.returned',
            runId: 'run_1',
            callNodeId: 'greet',
            attemptId: 'greet#0',
            childRunId: 'run_child',
            childOutcome: 'failure',
            outputs: {},
            reason: 'child pipeline is archived',
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText('child pipeline is archived')).toBeInTheDocument();
    expect(within(panel).queryByText(/reports another run/i)).not.toBeInTheDocument();
  });

  it('keeps the class on screen through a retry HOLD — it is the reason for the hold', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({
            type: 'node.dispatched',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            idempotent: true,
          }),
          envelope({
            type: 'node.failed',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            error: 'throttled',
            kind: 'transient',
            code: 'rate_limit',
          }),
          envelope({
            type: 'node.retryScheduled',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            nextAttemptAt: 1,
          }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(cellOf(await activityRow('HTTP request 1'), 'Error')).toHaveTextContent(
      'throttled (transient · rate_limit)',
    );
    // The held attempt's drawer still spells the class out.
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText('rate_limit')).toBeInTheDocument();
  });

  it('the OPEN drawer tracks the attempt as later frames arrive', async () => {
    // The drawer resolves its row against the latest read and its record from
    // the live log rather than snapshotting either, which is the whole reason it
    // can be opened on a running attempt.
    const dispatched = envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      idempotent: true,
    });
    useRunStreamMock.mockReturnValue(stream({ events: [dispatched] }));
    const { rerender } = renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(within(await openDrawer('HTTP request 1')).getByText('running')).toBeInTheDocument();

    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          dispatched,
          envelope({
            type: 'node.failed',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            error: 'boom',
            kind: 'permanent',
            code: 'auth',
          }),
        ],
      }),
    );
    rerender(
      <MemoryRouter>
        <RunDetailPage runId="run_1" />
      </MemoryRouter>,
    );
    // The rows are re-read as the log grows, a throttle step behind it.
    await waitFor(() => {
      const panel = screen.getByRole('region', { name: /Node HTTP request 1/ });
      expect(within(panel).getByText('failure')).toBeInTheDocument();
      expect(within(panel).getByText('auth')).toBeInTheDocument();
    });
  });
});

describe('RunDetailPage — how long a node took (#867)', () => {
  it('states the span of an attempt, and says nothing for a node that never started', async () => {
    // The fixture routes `greet --failure--> never`, so a successful `greet`
    // leaves `never` skipped — a row with no events at all, and therefore no
    // span. It is the empty case sitting right beside the measured one.
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            1_000,
          ),
          envelope(
            {
              type: 'node.succeeded',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              outputs: {},
            },
            4_200,
          ),
        ],
      }),
    );
    serveActivityRuns([skippedRow('never')]);
    renderWithRouter(<RunDetailPage runId="run_1" />);

    expect(cellOf(await activityRow('HTTP request 1'), 'Duration')).toHaveTextContent('3.2s');
    expect(cellOf(await activityRow('HTTP request 2'), 'Duration')).toHaveTextContent(/^$/);
  });

  it('the panel says a node was SKIPPED, not that it has yet to start (#1008)', async () => {
    // Three different absences render the same em-dash, and only one of them is
    // "the engine evaluates this in one step". The fixture routes
    // `greet --failure--> never`, so a successful `greet` leaves `never` with no
    // events at all. Telling an operator it was evaluated in a single step would
    // be a confident, wrong explanation — and so, #1008, is telling them it has
    // not started yet: it was routed around, so it is never going to. The
    // timeline on this same page has always said `skipped` for this node, and
    // the two surfaces described one fact differently.
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            1_000,
          ),
          envelope(
            {
              type: 'node.succeeded',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              outputs: {},
            },
            4_200,
          ),
        ],
      }),
    );
    serveActivityRuns([skippedRow('never')]);
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const panel = await openDrawer('HTTP request 2');
    expect(
      within(panel).getByText(/routed around, so it was never going to run/i),
    ).toBeInTheDocument();
    expect(within(panel).queryByText(/has not started/i)).not.toBeInTheDocument();
  });

  /**
   * #1008's other half — the new arm must not SWALLOW the case it sits in front
   * of. There was no genuinely-unstarted fixture on this page before: every
   * `attempts === 0` row the file rendered was in fact a skipped one, which is
   * exactly how the wrong sentence survived so long. Here `greet` is dispatched
   * and unsettled, so `never` is still `pending` — it really has not started,
   * and really might.
   *
   * #1484 M2 — read on the timeline. A pending node has no activity run (the
   * read model lists what ran or was skipped), so the drawer cannot be opened
   * on one; `NodeActivityPanel.test.tsx` pins the panel's own arm.
   */
  it('still says a PENDING node has not started (the skipped arm does not swallow it)', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            1_000,
          ),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);

    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    const pending = (await within(timeline).findByText('HTTP request 2')).closest('li')!;
    expect(pending).toHaveTextContent(/— has not started$/);
    expect(pending).not.toHaveTextContent(/skipped/);
  });

  it('the panel says an attempt is still OPEN rather than claiming a span for it', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            1_000,
          ),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText(/has not settled yet/i)).toBeInTheDocument();
  });

  /**
   * #890 — the Duration of a running node COUNTS UP, but only while this page
   * would hear it settle. These pin the PAGE's half of that (the stream phase
   * and the run's status); `NodeDuration.test.tsx` pins the counter's half and
   * `ActivityRunsTable.test.tsx` the activity-runs cell's.
   * `Date` and the interval are faked, `setTimeout` is not, so `findBy*` keeps
   * its real polling.
   */
  describe('#890 — a live elapsed counter', () => {
    const dispatchedAt1s = () => [
      envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
      envelope(
        {
          type: 'node.dispatched',
          runId: 'run_1',
          nodeId: 'greet',
          attemptId: 'greet#0',
          idempotent: true,
        },
        1_000,
      ),
    ];
    const durationCell = async () => cellOf(await activityRow('HTTP request 1'), 'Duration');

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 11_000 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('counts a running attempt up while the stream is live, in the activity runs and the drawer', async () => {
      useRunStreamMock.mockReturnValue(stream({ events: dispatchedAt1s() }));
      renderWithRouter(<RunDetailPage runId="run_1" />);
      const cell = await durationCell();
      expect(cell.textContent).toBe('10s so far');

      act(() => {
        screen.getByRole('button', { name: 'HTTP request 1' }).click();
      });
      const panel = screen.getByRole('region', { name: /^Node / });
      expect(panel.querySelector('strong')?.textContent).toBe('10s so far');
      expect(within(panel).getByText(/counts up from its start/)).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(cell.textContent).toBe('12s so far');
      expect(panel.querySelector('strong')?.textContent).toBe('12s so far');
    });

    it('does not count once the stream has CLOSED — a settle it cannot hear would leave it rising', async () => {
      useRunStreamMock.mockReturnValue(stream({ events: dispatchedAt1s(), phase: 'closed' }));
      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect((await durationCell()).textContent).toBe('');
    });

    it('does not count a never-closed span in a run that has FINISHED, even on a live socket', async () => {
      useRunStreamMock.mockReturnValue(
        stream({
          events: [
            ...dispatchedAt1s(),
            envelope({ type: 'run.finished', runId: 'run_1', outcome: 'failure' }),
          ],
        }),
      );
      renderWithRouter(<RunDetailPage runId="run_1" />);
      expect((await durationCell()).textContent).toBe('');
    });
  });

  it('the panel names a BACKWARDS span as a clock problem rather than leaving a bare em-dash', async () => {
    // Both stamps come from one single-writer append path, so an end before its
    // start is a corrupt log. It renders as unmeasured (never a clamped 0ms),
    // and this is the arm that stops that em-dash reading as a rendering bug.
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            9_000,
          ),
          envelope(
            {
              type: 'node.succeeded',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              outputs: {},
            },
            1_000,
          ),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    expect(within(panel).getByText(/recorded end precedes the start/i)).toBeInTheDocument();
  });

  it('the drawer says what the number MEANS, not just the number', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
          envelope(
            {
              type: 'node.dispatched',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              idempotent: true,
            },
            1_000,
          ),
          envelope(
            {
              type: 'node.succeeded',
              runId: 'run_1',
              nodeId: 'greet',
              attemptId: 'greet#0',
              outputs: {},
            },
            4_200,
          ),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const panel = await openDrawer('HTTP request 1');
    // Wall-clock, park-inclusive, retry-hold-exclusive: the three facts that
    // stop this being read as execution time or as an LLM call's latency.
    // One activity run is one attempt, so it says THIS attempt, not the latest.
    expect(within(panel).getByText(/wall clock for this attempt/i)).toBeInTheDocument();
    // #1594 OR40 S6h — behind the figure's `?`, not prose on the panel.
    expect(
      within(panel)
        .getByText(/wall clock for this attempt/i)
        .closest('details')
        ?.querySelector('summary'),
    ).toHaveAccessibleName('About Duration');
    expect(within(panel).getByText(/including any wait it parked on/i)).toBeInTheDocument();
    expect(within(panel).getByText(/excluding time held between retries/i)).toBeInTheDocument();
  });
});

describe('RunDetailPage — #866 the drawer says what an attempt SPENT and which tools it ran', () => {
  const dispatched = (nodeId: string, attemptId: string): EngineEvent => ({
    type: 'node.dispatched',
    runId: 'run_1',
    nodeId,
    attemptId,
    idempotent: true,
  });
  const metered = (fields: Record<string, unknown> = {}): EngineEvent =>
    ({
      type: 'activity.metered',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      meteringStatus: 'metered',
      ...fields,
    }) as EngineEvent;

  /** Open the drawer on `greet`'s `index`th activity run and hand back the panel. */
  async function openPanel(events: EngineEvent[], index = 0) {
    useRunStreamMock.mockReturnValue(stream({ events: events.map((e) => envelope(e)) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    return openDrawer('HTTP request 1', index);
  }

  it('states a priced node’s cost, its model and its token usage', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 1200, outputTokens: 340, costEstimate: 0.0055 }),
    ]);
    expect(within(panel).getByText('$0.0055')).toBeInTheDocument();
    expect(within(panel).getByText('claude-opus-4-8')).toBeInTheDocument();
    expect(within(panel).getByText('1,200 in · 340 out')).toBeInTheDocument();
  });

  it('never renders a spent-but-unpriceable node as $0.00', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      // A model with no known price: tokens counted, no `costEstimate` stamped.
      metered({ inputTokens: 10, outputTokens: 5 }),
    ]);
    expect(within(panel).getByText('Cost unknown')).toBeInTheDocument();
    expect(within(panel).queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('renders a lower bound when only SOME exchanges priced', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }),
      metered({ inputTokens: 10, outputTokens: 5 }),
    ]);
    expect(within(panel).getByText('At least $0.02')).toBeInTheDocument();
  });

  it('renders an agent_cli node as a covered cost with tokens UNREPORTED, not zero', async () => {
    // `cliSpendFact`: provider `agent_cli`, unpriced, and no token counts at all.
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ provider: 'agent_cli', model: 'cli', meteringStatus: 'unpriced' }),
    ]);
    expect(within(panel).getByText('No marginal cost')).toBeInTheDocument();
    expect(within(panel).getByText('not reported')).toBeInTheDocument();
    expect(within(panel).queryByText(/0 in · 0 out/)).not.toBeInTheDocument();
    // And the count is named as a floor, because a CLI reports none of the model
    // calls it drives internally.
    expect(within(panel).getByText(/floor, not a census/)).toBeInTheDocument();
  });

  it('shows no cost section at all for a node that never billed anything', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      {
        type: 'node.succeeded',
        runId: 'run_1',
        nodeId: 'greet',
        attemptId: 'greet#0',
        outputs: {},
      },
    ]);
    expect(
      within(panel).queryByRole('heading', { name: 'Cost & usage', hidden: true }),
    ).not.toBeInTheDocument();
  });

  it('lists the tools the node ran, flagging the ones that errored', async () => {
    const toolCall = (fields: Record<string, unknown>): EngineEvent =>
      ({
        type: 'activity.toolCalled',
        runId: 'run_1',
        nodeId: 'greet',
        attemptId: 'greet#0',
        round: 0,
        toolName: 'read_file',
        argsChars: 12,
        resultChars: 400,
        isError: false,
        ...fields,
      }) as EngineEvent;
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      toolCall({ toolName: 'read_file' }),
      toolCall({ toolName: 'grep', round: 1, isError: true }),
    ]);
    expect(within(panel).getByRole('heading', { name: 'Tool calls' })).toBeInTheDocument();
    expect(within(panel).getByText('read_file')).toBeInTheDocument();
    expect(within(panel).getByText('grep')).toBeInTheDocument();
    expect(within(panel).getByText(/1 of which returned an error/)).toBeInTheDocument();
  });

  it('says a tool-running node billed NOTHING, rather than hiding the section', async () => {
    /* The `||` arm: tool calls but no metered response. Reachable, and the case
       where an absent Cost section would be read as "the panel does not do
       cost" rather than as the finding it is — a timed-out provider call
       records no exchange at all, deliberately. */
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      {
        type: 'activity.toolCalled',
        runId: 'run_1',
        nodeId: 'greet',
        attemptId: 'greet#0',
        round: 0,
        toolName: 'read_file',
        argsChars: 4,
        resultChars: 8,
        isError: false,
      } as EngineEvent,
    ]);
    expect(within(panel).getByRole('heading', { name: 'Cost & usage' })).toBeInTheDocument();
    expect(within(panel).getByText('No billed exchange')).toBeInTheDocument();
    expect(within(panel).getByText(/TIMED OUT records no exchange/)).toBeInTheDocument();
  });

  /* #1484 M2 — rewritten. The old drill-in read the node's fold, whose cost sums
     every `id@n` item; the drawer shows ONE item's attempt, so it states that
     item's spend and drops the sum caveat. */
  it('says what ONE foreach item spent, not the sum of every item', async () => {
    const panel = await openPanel(
      [
        dispatched('greet@1', 'greet@1#0'),
        dispatched('greet@2', 'greet@2#0'),
        metered({
          nodeId: 'greet@1',
          attemptId: 'greet@1#0',
          inputTokens: 1,
          outputTokens: 1,
          costEstimate: 0.1,
        }),
        metered({
          nodeId: 'greet@2',
          attemptId: 'greet@2#0',
          inputTokens: 1,
          outputTokens: 1,
          costEstimate: 0.2,
        }),
      ],
      1,
    );
    expect(within(panel).getByText('$0.20')).toBeInTheDocument();
    expect(within(panel).queryByText('$0.30')).not.toBeInTheDocument();
    expect(within(panel).queryByText(/SUMS every result keyed/)).not.toBeInTheDocument();
  });

  it('names an unnamed tool as unnamed, and truncates a long list out loud', async () => {
    const call = (i: number): EngineEvent =>
      ({
        type: 'activity.toolCalled',
        runId: 'run_1',
        nodeId: 'greet',
        attemptId: 'greet#0',
        round: i,
        // The LAST call is structurally nameless — kept in view by the
        // keep-the-most-recent truncation, which is the point of both halves.
        toolName: i === 120 ? '' : `tool_${i}`,
        argsChars: 1,
        resultChars: 1,
        isError: false,
      }) as EngineEvent;
    const calls = Array.from({ length: 121 }, (_, i) => call(i));
    const panel = await openPanel([dispatched('greet', 'greet#0'), ...calls]);
    expect(within(panel).getByText(/showing the most recent 100 of 121 calls/)).toBeInTheDocument();
    expect(within(panel).getByText('unnamed')).toBeInTheDocument();
    // Truncated from the FRONT: the oldest call is gone, the newest is not.
    expect(within(panel).queryByText('tool_0')).not.toBeInTheDocument();
    expect(within(panel).getByText('tool_119')).toBeInTheDocument();
  });

  it('reports ONE side of a token count without inventing the other', async () => {
    /* `meterUsage` stamps whichever side the provider sent. Rendering the
       unmeasured side as `0 out` is the manufactured zero this panel exists to
       refuse — and it is the arm a single combined "tokens reported" flag got
       wrong. */
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 4000, meteringStatus: 'unknown' }),
    ]);
    expect(within(panel).getByText('4,000 in · output not reported')).toBeInTheDocument();
    expect(within(panel).queryByText(/0 out/)).not.toBeInTheDocument();
  });

  it('says the token sums are partial when only some exchanges reported a side', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }),
      metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }),
      metered({ outputTokens: 5, meteringStatus: 'unknown' }),
    ]);
    expect(
      within(panel).getByText(/2 of 3 reported input and 3 of 3 reported output/),
    ).toBeInTheDocument();
  });

  it('never composes a lower bound out of an amount too small to state', async () => {
    /* A genuinely-stamped `costEstimate: 0` (a free model in the price table)
       alongside an unpriceable exchange. "At least $0.00" is the exact reading
       this surface exists to prevent, and the sub-micro-dollar case composes into
       the self-contradictory "At least < $0.000001". Both collapse to the one
       true statement: the priced part tells us nothing. */
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 1, outputTokens: 1, costEstimate: 0 }),
      metered({ inputTokens: 1, outputTokens: 1 }),
    ]);
    expect(within(panel).getByText('Cost unknown')).toBeInTheDocument();
    expect(within(panel).queryByText(/At least/)).not.toBeInTheDocument();
    /* And the SENTENCE agrees with the headline. Promising "the figure" while
       the headline deliberately withheld one is the contradiction the shared
       `statesAnAmount` predicate exists to stop. */
    expect(within(panel).queryByText(/The figure is what the rest cost/)).not.toBeInTheDocument();
    expect(within(panel).getByText(/less than a millionth of a dollar/)).toBeInTheDocument();
  });

  it('says an unsettled node’s spend is SO FAR, not a final figure', async () => {
    // Dispatched and never settled — the live-tail case.
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 1, outputTokens: 1, costEstimate: 0.5 }),
    ]);
    expect(within(panel).getByText(/spent SO FAR/)).toBeInTheDocument();
  });

  it('does not qualify a FIGURE when the headline never showed one', async () => {
    /* Unsettled, and nothing priced — the headline is "Cost unknown" and its own
       sentence says a number is deliberately not shown. A caveat about "what it
       has spent SO FAR" would qualify a figure that is not on screen. */
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 10, outputTokens: 5 }),
    ]);
    expect(within(panel).getByText('Cost unknown')).toBeInTheDocument();
    expect(within(panel).queryByText(/spent SO FAR/)).not.toBeInTheDocument();
    // The useful half of the caveat survives, worded for a panel with no figure.
    expect(within(panel).getByText(/more exchanges may still be billed/)).toBeInTheDocument();
  });

  it('does not caveat a SETTLED node’s spend as still running', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 1, outputTokens: 1, costEstimate: 0.5 }),
      {
        type: 'node.succeeded',
        runId: 'run_1',
        nodeId: 'greet',
        attemptId: 'greet#0',
        outputs: {},
      },
    ]);
    expect(within(panel).queryByText(/spent SO FAR/)).not.toBeInTheDocument();
  });

  it('shows no tool-call section for a node that ran none', async () => {
    const panel = await openPanel([
      dispatched('greet', 'greet#0'),
      metered({ inputTokens: 1, outputTokens: 1, costEstimate: 0.5 }),
    ]);
    expect(
      within(panel).queryByRole('heading', { name: 'Tool calls', hidden: true }),
    ).not.toBeInTheDocument();
  });
});

/**
 * RS2 — the rerun action. The engine half (`POST /api/runs/:id/rerun-from-failed`)
 * shipped with the RS series and had no caller at all, so an operator could not
 * rerun a failed run from the product.
 *
 * NAVIGATION on success is deliberately NOT asserted here: `renderWithRouter`
 * mounts a router that goes nowhere, and its own docblock says destination
 * assertions belong on the real `ROUTES`. The e2e spec covers the landing,
 * end to end, against a real rerun. What these specs pin is the decision to
 * call the server, and everything the page says around it.
 */
describe('RunDetailPage — the rerun-from-failed action (RS2)', () => {
  const ACTION = 'Rerun from failed';

  /** Mount with the run row in `status`; an empty stream leaves the row as the
        page's status source, which is the case an operator sees on a finished
        run they navigated to fresh. */
  async function mountWithStatus(status: Run['status'], overrides: Partial<Run> = {}) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status, finishedAt: 1_700_000_001_000, ...overrides }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  /* A BLOCK body, not `() => mock.mockResolvedValue(…)`: that returns the mock,
       and vitest runs a function returned from `beforeEach` as the test's
       TEARDOWN. So it called `rerunFromFailed` once more after every test, and in
       a test that armed it to reject, the rejection failed the test after its
       assertions had passed (#897). Lint now refuses the expression form. */
  beforeEach(() => {
    rerunFromFailedMock.mockResolvedValue({ runId: 'run_2' });
  });

  it.each(['failure', 'interrupted'] as const)('offers the action on a %s run', async (s) => {
    await mountWithStatus(s);
    expect(screen.getByRole('button', { name: ACTION })).toBeInTheDocument();
  });

  it.each(['success', 'running'] as const)('withholds the action on a %s run', async (s) => {
    await mountWithStatus(s);
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  /* The rerun spec requires the UI warn that a rerun "may incur additional
       cost" — copied nodes are free, but everything from the failure onward
       re-executes and meters. Asserted on the RENDERED page, not just on the
       constant, so removing it from the JSX fails here. */
  it('warns that the rerun may cost money, beside the button', async () => {
    await mountWithStatus('failure');
    expect(screen.getByText(/may incur additional cost/)).toBeInTheDocument();
    // #1484 M2 — the warning is the button's description, so it is read with it.
    expect(screen.getByRole('button', { name: 'Rerun from failed' })).toHaveAccessibleDescription(
      /may incur additional cost/,
    );
  });

  it('asks the server to rerun THIS run when clicked', async () => {
    await mountWithStatus('failure');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(rerunFromFailedMock).toHaveBeenCalledWith('run_1');
  });

  /* #897 — the refusal arm. The server refuses an ineligible run with its own
       sentence (a 409 and a reason), and repeating that sentence is the whole
       point of the error surface; the button must come back so the operator is
       not stranded on "Starting rerun…". */
  it('says why the server refused, and gives the button back', async () => {
    rerunFromFailedMock.mockRejectedValue(new ApiError(409, 'run_1 is not eligible for rerun'));
    await mountWithStatus('failure');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(await screen.findByRole('alert')).toHaveTextContent('run_1 is not eligible for rerun');
    expect(screen.getByRole('button', { name: ACTION })).toBeEnabled();
  });

  /* A rerun is NOT idempotent — a second in-flight click would start a second
       run and spend money twice. The button disables itself the moment the
       request goes out, so the second click cannot land. */
  it('starts only one rerun when the button is clicked twice', async () => {
    let release!: (v: { runId: string }) => void;
    rerunFromFailedMock.mockReturnValue(
      new Promise<{ runId: string }>((resolve) => {
        release = resolve;
      }),
    );
    await mountWithStatus('failure');
    const button = screen.getByRole('button', { name: ACTION });
    await userEvent.click(button);
    const busy = await screen.findByRole('button', { name: 'Starting rerun…' });
    expect(busy).toBeDisabled();
    await userEvent.click(busy);
    expect(rerunFromFailedMock).toHaveBeenCalledTimes(1);
    release({ runId: 'run_2' });
  });

  /* RS6 lineage. `rerunOf` is the durable row projection of
       `run.started.rerunOf`, so a rerun can always say what it came from. An
       ORDINARY run gets no row at all rather than a row reading "—". */
  it('links back to the source run, and says nothing on a run that is not a rerun', async () => {
    await mountWithStatus('failure', { rerunOf: 'run_0' });
    expect(screen.getByText('Rerun of')).toBeInTheDocument();
    /* #1232 — an ANCHOR, and pinned by role so a regression to
       `navigate`-on-a-button reds here rather than silently taking away
       hover/copy/middle-click/new-tab. Named `Source run …` rather than by the
       bare id, the same treatment an unnamed `Parent` and `RunsPage`'s Run ID link get:
       "run_0" alone tells a screen-reader user nothing about where it goes.

       Containment (2.5.3) is asserted through the shared helper rather than by
       eye: here the visible text is the id itself, so the name has to END with
       what the row renders. */
    const link = screen.getByRole('link', { name: 'Source run run_0' });
    expect(link).toHaveAttribute('href', '/monitor/runs/run_0');
    expect(link.textContent).toBe('run_0');
    expectAccessibleNameContainsText(link);
  });

  it('shows no lineage row on an original run', async () => {
    await mountWithStatus('failure');
    expect(screen.queryByText('Rerun of')).not.toBeInTheDocument();
  });
});

/**
 * #1484 OR35 M4 — the plain Rerun: a fresh run of the version that ran, with
 * its params, offered on every run that has ended (`POST /api/runs/:id/rerun`).
 */
describe('RunDetailPage — the plain Rerun (OR35 M4)', () => {
  const ACTION = 'Rerun';

  async function mountWithStatus(status: Run['status']) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status, finishedAt: 1_700_000_001_000 }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  beforeEach(() => {
    rerunRunMock.mockResolvedValue({ outcome: 'started', runId: 'run_2' });
  });

  it.each(['success', 'failure', 'cancelled'] as const)('offers Rerun on a %s run', async (s) => {
    await mountWithStatus(s);
    expect(screen.getByRole('button', { name: ACTION })).toBeInTheDocument();
  });

  it.each(['running', 'waiting'] as const)('withholds Rerun on a %s run', async (s) => {
    await mountWithStatus(s);
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  it('asks the server to rerun THIS run when clicked', async () => {
    await mountWithStatus('success');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(rerunRunMock).toHaveBeenCalledWith('run_1');
  });

  it('says why when the server starts nothing, and gives the button back', async () => {
    rerunRunMock.mockResolvedValue({
      outcome: 'skipped',
      reason: 'the pipeline is already running its maximum of 1 at once',
    });
    await mountWithStatus('success');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(await screen.findByRole('alert')).toHaveTextContent('its maximum of 1 at once');
    expect(screen.getByRole('button', { name: ACTION })).toBeEnabled();
  });

  it('says why the server refused', async () => {
    rerunRunMock.mockRejectedValue(new ApiError(409, 'pipeline is archived'));
    await mountWithStatus('failure');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    expect(await screen.findByRole('alert')).toHaveTextContent('pipeline is archived');
  });
});

/**
 * #1484 OR35 M4 — Rerun with params…: the plain Rerun's form, prefilled with
 * the values this run had, posting what the operator edits.
 */
describe('RunDetailPage — Rerun with params (OR35 M4)', () => {
  const ACTION = 'Rerun with params…';
  const withParams = () =>
    version({
      params: [
        { name: 'greeting', type: 'string', required: false, default: 'hello' },
        { name: 'count', type: 'number', required: false, default: 1 },
      ],
    });

  async function mountWith(status: Run['status'], doc = withParams()) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status, finishedAt: 1_700_000_001_000 }),
      pipelineVersion: doc,
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  beforeEach(() => {
    rerunRunMock.mockResolvedValue({ outcome: 'started', runId: 'run_2' });
  });

  it('offers the form on an ended run whose version takes params', async () => {
    await mountWith('success');
    expect(screen.getByRole('button', { name: ACTION })).toBeInTheDocument();
  });

  it('withholds it on a running run', async () => {
    await mountWith('running');
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  it('withholds it on a version with no params', async () => {
    await mountWith('success', version());
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  it("prefills this run's values and posts the edited ones", async () => {
    await mountWith('failure');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    const form = await screen.findByRole('dialog', { name: 'Rerun with params' });
    // The run had greeting "hi"; count it did not set, so its default shows.
    expect(within(form).getByLabelText('greeting')).toHaveValue('hi');
    expect(within(form).getByLabelText('count')).toHaveValue('1');
    await userEvent.clear(within(form).getByLabelText('count'));
    await userEvent.type(within(form).getByLabelText('count'), '5');
    await userEvent.click(within(form).getByRole('button', { name: 'Start rerun' }));
    expect(rerunRunMock).toHaveBeenCalledWith('run_1', { greeting: 'hi', count: 5 });
  });

  it('says why the server refused, and keeps the form open', async () => {
    rerunRunMock.mockRejectedValue(new ApiError(400, 'count: expected a number'));
    await mountWith('success');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    const form = await screen.findByRole('dialog', { name: 'Rerun with params' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start rerun' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('count: expected a number');
  });
});

/**
 * #1484 OR35 M4 — Rerun from activity…: pick an activity of the version that
 * ran; it and everything after it run again on the work before it
 * (`POST /api/runs/:id/rerun-from-activity`). Offered on every run that has
 * ended, and asked before it starts, since it may cost money.
 */
describe('RunDetailPage — Rerun from activity (OR35 M4)', () => {
  const PICKER = 'Rerun from activity';

  async function mountWithStatus(status: Run['status']) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status, finishedAt: 1_700_000_001_000 }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  beforeEach(() => {
    rerunFromActivityMock.mockResolvedValue({ runId: 'run_2' });
  });

  it.each(['success', 'failure'] as const)('offers the picker on a %s run', async (s) => {
    await mountWithStatus(s);
    expect(await screen.findByRole('combobox', { name: PICKER })).toBeInTheDocument();
  });

  it('withholds the picker on a running run', async () => {
    await mountWithStatus('running');
    expect(screen.queryByRole('combobox', { name: PICKER })).not.toBeInTheDocument();
  });

  it('asks first, then reruns THIS run from the picked activity', async () => {
    await mountWithStatus('success');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: PICKER }), 'never');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('may incur additional cost');
    expect(rerunFromActivityMock).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rerun from here' }));
    expect(rerunFromActivityMock).toHaveBeenCalledWith('run_1', 'never');
  });

  it('starts nothing when the question is dismissed', async () => {
    await mountWithStatus('success');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: PICKER }), 'never');
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(rerunFromActivityMock).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: PICKER })).toHaveValue('');
  });

  it('says why the server refused', async () => {
    rerunFromActivityMock.mockRejectedValue(
      new ApiError(409, 'a rerun of it is already in progress'),
    );
    await mountWithStatus('failure');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: PICKER }), 'greet');
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rerun from here' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already in progress');
  });
});

/**
 * CX4 (#1320) — the cancel action. The engine and server halves (CX1/CX2) are
 * pinned in their own packages; these pin the page: where the control is
 * offered, what the confirmation says, how a refusal and the queued row-patch
 * are shown, and that "Cancelling…" is read off the LOG, not the 202.
 */
describe('RunDetailPage — the cancel-run action (CX4)', () => {
  const ACTION = 'Cancel run';
  const started = () =>
    envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} });
  const dispatched = () =>
    envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      idempotent: true,
    });
  const cancelRequested = () =>
    envelope({ type: 'run.cancelRequested', runId: 'run_1', source: { kind: 'operator' } });

  async function mountWithStatus(status: Run['status']) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  beforeEach(() => {
    cancelRunMock.mockResolvedValue({ runId: 'run_1', state: 'requested' });
  });

  it.each(['pending', 'queued', 'running', 'waiting'] as const)(
    'offers the action on a %s run',
    async (s) => {
      await mountWithStatus(s);
      expect(screen.getByRole('button', { name: ACTION })).toBeInTheDocument();
    },
  );

  it.each(['success', 'failure', 'interrupted', 'skipped', 'cancelled'] as const)(
    'withholds the action on a %s run',
    async (s) => {
      await mountWithStatus(s);
      expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
    },
  );

  it('confirms first, naming what is in progress, then cancels THIS run', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: [started(), dispatched()] }));
    await mountWithStatus('running');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    // #1397 — "Keep running", not a second "Cancel" beside "Cancel run".
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel this run?' });
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(cancelRunMock).not.toHaveBeenCalled();
    const text = await answerConfirm(userEvent, 'accept');
    expect(text).toContain('HTTP request 1 — running');
    expect(text).toContain('is not undone');
    expect(cancelRunMock).toHaveBeenCalledWith('run_1');
  });

  it('sends nothing when the confirmation is declined', async () => {
    await mountWithStatus('running');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    await answerConfirm(userEvent, 'cancel');
    expect(cancelRunMock).not.toHaveBeenCalled();
  });

  it('says why the server refused, and gives the button back', async () => {
    cancelRunMock.mockRejectedValue(new ApiError(409, "run 'run_1' has already ended (success)"));
    await mountWithStatus('running');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    await answerConfirm(userEvent, 'accept');
    expect(await screen.findByRole('alert')).toHaveTextContent('has already ended (success)');
    expect(screen.getByRole('button', { name: ACTION })).toBeEnabled();
  });

  /* A queued run is cancelled by a row patch and has no log (spec D5), so no
     event will ever tail in: the page must re-read the row or it would keep
     saying `queued` over a run that is gone. */
  it('re-reads the row when a QUEUED run is cancelled outright', async () => {
    cancelRunMock.mockResolvedValue({ runId: 'run_1', state: 'cancelled' });
    vi.mocked(runsApi.getRun).mockResolvedValue(run({ status: 'cancelled' }));
    await mountWithStatus('queued');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    await answerConfirm(userEvent, 'accept');
    expect(
      await screen.findByText('cancelled', { selector: '.run-header .run-status' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  it('still shows a QUEUED cancel as done when the re-read fails — the 202 already said so', async () => {
    cancelRunMock.mockResolvedValue({ runId: 'run_1', state: 'cancelled' });
    vi.mocked(runsApi.getRun).mockRejectedValue(new Error('network blip'));
    await mountWithStatus('queued');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    await answerConfirm(userEvent, 'accept');
    expect(
      await screen.findByText('cancelled', { selector: '.run-header .run-status' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  /* The 202 is not the fact: a `requested` intent lost with a crashed process
     leaves the run running (D6/D7). Only the folded `run.cancelRequested` may
     turn the header into "Cancelling…". */
  it('says "Cancelling…" once the cancel is on the LOG, and not before', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: [started(), dispatched()] }));
    await mountWithStatus('running');
    await userEvent.click(screen.getByRole('button', { name: ACTION }));
    await answerConfirm(userEvent, 'accept');
    expect(cancelRunMock).toHaveBeenCalled();
    expect(screen.queryByText('Cancelling…', { selector: '.run-status' })).not.toBeInTheDocument();
  });

  it('shows "Cancelling…" while a folded cancel drains, and withdraws the control', async () => {
    useRunStreamMock.mockReturnValue(
      stream({ events: [started(), dispatched(), cancelRequested()] }),
    );
    await mountWithStatus('running');
    expect(screen.getByText('Cancelling…', { selector: '.run-status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();
  });

  /* #1484 M2 — a node the cancel kept from starting never ran, so it has no
     activity run; the timeline's untimed list names it (CX4 wording). */
  it('shows a cancelled run, and names the node the cancel kept from starting', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          started(),
          dispatched(),
          cancelRequested(),
          envelope({
            type: 'node.failed',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            error: 'run cancelled',
            kind: 'cancelled',
            code: 'run_cancelled',
          } as EngineEvent),
          envelope({
            type: 'run.finished',
            runId: 'run_1',
            outcome: 'cancelled',
            reason: 'cancelled:operator',
          }),
        ],
      }),
    );
    await mountWithStatus('running');
    expect(
      await screen.findByText('cancelled', { selector: '.run-header .run-status' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Cancelling…')).not.toBeInTheDocument();
    expect(timelineSection()).toHaveTextContent('not run (cancelled)');
    expect(timelineSection()).not.toHaveTextContent('has not started');
  });
});

/**
 * #900 — the "waiting on a callback" surface.
 *
 * A16 shipped the whole producer (the correlation row, the derived capability
 * token, `GET /api/runs/:id/external-waits`) and nothing in the web app called
 * it, so a run parked on a human-approval webhook was a dead end: the header
 * said `waiting (callback)` and the page offered no way to find out where that
 * callback goes.
 *
 * These drive the page against a REAL parked log — `run.waiting{waiting_external}`
 * is the event the reducer folds — so what is asserted is the rendered surface
 * over the same state the engine produces, not a hand-built status.
 */
describe('RunDetailPage — #900 waiting on a callback', () => {
  const WAIT = {
    nodeId: 'approve',
    attemptId: 'approve#0',
    expiresAt: 1_700_000_900_000,
    callbackPath: '/api/external-wait/tok_abc',
  };

  /* Scoped to the new list. The activity runs and the drawer name the same node
     with the same string (which is #882 working), so an unscoped query for it
     matches three elements and throws. */
  const pendingList = () => screen.findByRole('list', { name: 'Pending callbacks' });

  const parkedOn = (reason: 'waiting_timer' | 'waiting_external') => [
    envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
    envelope({ type: 'run.waiting', runId: 'run_1', reason }),
  ];

  async function mountParked(
    reason: 'waiting_timer' | 'waiting_external' = 'waiting_external',
    doc = approvalDoc(),
  ) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'waiting' }),
      pipelineVersion: doc,
    });
    useRunStreamMock.mockReturnValue(stream({ events: parkedOn(reason) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByText('Run');
  }

  it('names the parked node and reveals its callback path on demand', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked();

    // Named by the one name #878 gives an activity — kind plus within-kind
    // ordinal — and never by the raw `n_<uuid>` the canvas mints.
    expect(within(await pendingList()).getByText('Webhook (external wait) 1')).toBeVisible();

    /* The token is a live bearer credential, so it is NOT painted onto the page:
       it appears only once asked for, matching the webhook-secret reveal on the
       triggers page. */
    expect(screen.queryByText(/tok_abc/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show callback URL' }));
    expect(screen.getByText(/\/api\/external-wait\/tok_abc/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Hide callback URL' }));
    expect(screen.queryByText(/tok_abc/)).not.toBeInTheDocument();
  });

  it('renders the path as TEXT, never as a link', async () => {
    /* A link would navigate somewhere useless (the route is POST-only) and would
       leak the capability token through the Referer header on any external
       navigation. */
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked();
    await userEvent.click(await screen.findByRole('button', { name: 'Show callback URL' }));
    expect(screen.queryByRole('link', { name: /external-wait/ })).not.toBeInTheDocument();
  });

  it('says nothing, and asks nothing, on a run parked on a TIMER', async () => {
    /* The whole reason the gate is the waiting REASON and not the bare status: a
       timer park is equally `waiting` and owes no callback. */
    await mountParked('waiting_timer');
    expect(await screen.findByText('waiting (timer)', { selector: '.run-status' })).toBeVisible();
    expect(screen.queryByText('Waiting on a callback')).not.toBeInTheDocument();
    expect(listExternalWaitsMock).not.toHaveBeenCalled();
  });

  it('states what the callback body must contain, read off the declared contract', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked('waiting_external', approvalDoc([{ name: 'decision', type: 'string' }]));
    // A missing declared key is a 422 that leaves the node parked, so an operator
    // handed only a URL would find this out by failing.
    expect(await screen.findByText(/must be JSON supplying “decision” \(string\)/)).toBeVisible();
  });

  it('#914 — composes declared callback outputs as fields and counts down to expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 1_700_000_890_000 });
    try {
      listExternalWaitsMock.mockResolvedValue([WAIT]);
      await mountParked(
        'waiting_external',
        approvalDoc([
          { name: 'decision', type: 'string' },
          { name: 'score', type: 'number', optional: true },
          { name: 'approved', type: 'boolean' },
          { name: 'metadata', type: 'json', optional: true },
        ]),
      );

      await userEvent.click(await screen.findByRole('button', { name: /^Complete wait for / }));
      expect(screen.getByRole('textbox', { name: 'decision' })).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'score' })).toHaveAttribute(
        'inputmode',
        'decimal',
      );
      expect(screen.getByRole('combobox', { name: 'approved' })).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'metadata' })).toBeVisible();
      expect(screen.getByText('expires in 10s')).toBeVisible();

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(screen.getByText('expires in 9s')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#914 — sends typed field values, while retaining raw JSON as an escape hatch', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    completeExternalWaitMock.mockResolvedValue(undefined);
    await mountParked(
      'waiting_external',
      approvalDoc([
        { name: 'decision', type: 'string' },
        { name: 'score', type: 'number', optional: true },
        { name: 'approved', type: 'boolean' },
        { name: 'metadata', type: 'json', optional: true },
      ]),
    );

    await userEvent.click(await screen.findByRole('button', { name: /^Complete wait for / }));
    await userEvent.type(screen.getByRole('textbox', { name: 'decision' }), 'approve');
    await userEvent.type(screen.getByRole('textbox', { name: 'score' }), '2.5');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'approved' }), 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Complete this wait' }));
    await vi.waitFor(() =>
      expect(completeExternalWaitMock).toHaveBeenCalledWith('run_1', {
        nodeId: 'approve',
        attemptId: 'approve#0',
        payload: { decision: 'approve', score: 2.5, approved: true },
      }),
    );

    // The form is a convenience, never a lossy restriction on debugging input.
    await userEvent.click(screen.getByRole('button', { name: /^Complete wait for / }));
    await userEvent.click(screen.getByRole('button', { name: 'Use raw JSON instead' }));
    expect(screen.getByRole('textbox', { name: /Callback body/ })).toBeVisible();
  });

  it('says a no-outputs webhook discards whatever body it is sent', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked();
    expect(await screen.findByText(/declares no outputs/)).toBeVisible();
  });

  it('names the INSTANCE when a parallel foreach body parked', async () => {
    // The engine parks `approve@1`; the doc only has `approve`. The name comes
    // from the resolved doc node, and the instance key is what says WHICH one.
    listExternalWaitsMock.mockResolvedValue([{ ...WAIT, nodeId: 'approve@1' }]);
    await mountParked();
    const list = within(await pendingList());
    expect(list.getByText('Webhook (external wait) 1')).toBeVisible();
    expect(list.getByText('approve@1')).toBeVisible();
  });

  it('surfaces a failed lookup instead of reading as "no callback owed"', async () => {
    listExternalWaitsMock.mockRejectedValue(new Error('boom'));
    await mountParked();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The pending callbacks could not be loaded');
    expect(alert).toHaveTextContent('boom');
    // And no reveal control, because there is nothing to reveal.
    expect(screen.queryByRole('button', { name: 'Show callback URL' })).not.toBeInTheDocument();
  });

  it('says it is still LOADING before the list arrives', async () => {
    let release!: (waits: (typeof WAIT)[]) => void;
    listExternalWaitsMock.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await mountParked();
    expect(await screen.findByText(/Loading the pending callbacks/)).toBeVisible();
    // And it is genuinely a WAITING state, not the empty one wearing a spinner.
    expect(screen.queryByText(/No callback is pending/)).not.toBeInTheDocument();
    release([WAIT]);
    expect(within(await pendingList()).getByText('Webhook (external wait) 1')).toBeVisible();
  });

  it('says a settled wait is settled, rather than loading forever', async () => {
    // Parked, but the list came back EMPTY — the wait settled between the status
    // frame and this fetch. A spinner that never resolves would be a lie.
    listExternalWaitsMock.mockResolvedValue([]);
    await mountParked();
    expect(await screen.findByText(/No callback is pending/)).toBeVisible();
    expect(screen.queryByText(/Loading the pending callbacks/)).not.toBeInTheDocument();
  });

  it('re-asks on a NEW park, so a second webhook never shows the first dead token', async () => {
    /* Two webhooks in sequence: the completion of one and the park of the next
       can arrive in a single stream batch, so the un-parked state may never
       render. Counting `externalWait.created` is what makes the refetch survive
       that batching. */
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'waiting' }),
      pipelineVersion: approvalDoc(),
    });
    const first = [
      ...parkedOn('waiting_external'),
      envelope({
        type: 'externalWait.created',
        runId: 'run_1',
        nodeId: 'approve',
        attemptId: 'approve#0',
        dueAt: WAIT.expiresAt,
      }),
    ];
    useRunStreamMock.mockReturnValue(stream({ events: first }));
    const { rerender } = renderWithRouter(<RunDetailPage runId="run_1" />);
    await pendingList();
    expect(listExternalWaitsMock).toHaveBeenCalledTimes(1);

    listExternalWaitsMock.mockResolvedValue([
      { ...WAIT, callbackPath: '/api/external-wait/tok_2' },
    ]);
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          ...first,
          envelope({
            type: 'externalWait.completed',
            runId: 'run_1',
            nodeId: 'approve',
            previousAttemptId: 'approve#0',
            outputs: {},
          }),
          envelope({ type: 'run.waiting', runId: 'run_1', reason: 'waiting_external' }),
          envelope({
            type: 'externalWait.created',
            runId: 'run_1',
            nodeId: 'approve',
            attemptId: 'approve#1',
            dueAt: WAIT.expiresAt,
          }),
        ],
      }),
    );
    /* Wrapped, because `rerender` replaces the WHOLE tree — including the
       `MemoryRouter` `renderWithRouter` supplied — and the page calls
       `useNavigate`, which throws outside a router. */
    rerender(
      <MemoryRouter>
        <RunDetailPage runId="run_1" />
      </MemoryRouter>,
    );

    await vi.waitFor(() => expect(listExternalWaitsMock).toHaveBeenCalledTimes(2));
    await userEvent.click(await screen.findByRole('button', { name: 'Show callback URL' }));
    expect(screen.getByText(/tok_2/)).toBeInTheDocument();
    // The title's actual claim: the FIRST park's token is gone, not merely that
    // the second one arrived.
    expect(screen.queryByText(/tok_abc/)).not.toBeInTheDocument();
  });

  /**
   * The case a `created`-only tick could not see, and the reason the epoch counts
   * settlements too.
   *
   * TWO webhooks parked at once — a fork, or a `foreach` webhook body. Completing
   * one leaves the other parked, so the reducer answers `waiting_external` again
   * and the run re-parks with NO new `externalWait.created`. A tick that counted
   * only parks would not move, the list would never be re-asked, and the completed
   * wait's dead token would stay on screen.
   */
  it('re-asks when one of TWO concurrent waits completes, dropping the dead one', async () => {
    const second = { ...WAIT, nodeId: 'approve2', attemptId: 'approve2#0' };
    listExternalWaitsMock.mockResolvedValue([WAIT, second]);
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'waiting' }),
      pipelineVersion: approvalDoc(),
    });
    const bothParked = [
      ...parkedOn('waiting_external'),
      envelope({
        type: 'externalWait.created',
        runId: 'run_1',
        nodeId: 'approve',
        attemptId: 'approve#0',
        dueAt: WAIT.expiresAt,
      }),
      envelope({
        type: 'externalWait.created',
        runId: 'run_1',
        nodeId: 'approve2',
        attemptId: 'approve2#0',
        dueAt: WAIT.expiresAt,
      }),
    ];
    useRunStreamMock.mockReturnValue(stream({ events: bothParked }));
    const { rerender } = renderWithRouter(<RunDetailPage runId="run_1" />);
    await pendingList();
    expect(listExternalWaitsMock).toHaveBeenCalledTimes(1);

    // One completes. The run STAYS parked on the other — note there is no further
    // `externalWait.created` in this batch, which is the whole point.
    listExternalWaitsMock.mockResolvedValue([second]);
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          ...bothParked,
          envelope({
            type: 'externalWait.completed',
            runId: 'run_1',
            nodeId: 'approve',
            previousAttemptId: 'approve#0',
            outputs: {},
          }),
          envelope({ type: 'run.waiting', runId: 'run_1', reason: 'waiting_external' }),
        ],
      }),
    );
    rerender(
      <MemoryRouter>
        <RunDetailPage runId="run_1" />
      </MemoryRouter>,
    );

    await vi.waitFor(() => expect(listExternalWaitsMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect(within(await pendingList()).getAllByRole('listitem')).toHaveLength(1),
    );
  });

  /**
   * #901 — completing the wait from the app, the half #900 deliberately left out.
   *
   * The behaviours worth pinning are the ones a screenshot cannot show: that no
   * capability token is sent, that a typo is caught before it becomes a useless
   * framework 400, that a refusal leaves the editor usable, and — the one that
   * required the draft to live on `RunDetailPage` — that unsaved input survives the
   * epoch remount an unrelated wait can trigger at any moment.
   */
  async function openEditor() {
    await userEvent.click(await screen.findByRole('button', { name: /^Complete wait for / }));
    return screen.getByRole('textbox', { name: /Callback body/ });
  }

  it('#901 — completing a wait posts the attempt and payload, and never a token', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    completeExternalWaitMock.mockResolvedValue(undefined);
    await mountParked();

    await userEvent.type(await openEditor(), '{{"decision": "approve"}');
    await userEvent.click(screen.getByRole('button', { name: 'Complete this wait' }));

    await vi.waitFor(() => expect(completeExternalWaitMock).toHaveBeenCalledTimes(1));
    expect(completeExternalWaitMock).toHaveBeenCalledWith('run_1', {
      nodeId: 'approve',
      attemptId: 'approve#0',
      payload: { decision: 'approve' },
    });
    // The point of the owner-scoped route: the token the GET revealed is not what
    // authorizes this, and it must not be along for the ride.
    const sent = JSON.stringify(completeExternalWaitMock.mock.calls[0]);
    expect(sent).not.toContain('tok_abc');
    expect(sent).not.toContain('external-wait/');
  });

  it('#901 — an EMPTY editor completes with {}, not with nothing', async () => {
    // `payload` is required server-side with no default, so "I typed nothing" has
    // to become an explicit empty object here rather than an absent field the
    // route would have to invent a meaning for.
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    completeExternalWaitMock.mockResolvedValue(undefined);
    await mountParked();

    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Complete this wait' }));

    await vi.waitFor(() => expect(completeExternalWaitMock).toHaveBeenCalledTimes(1));
    expect(completeExternalWaitMock.mock.calls[0]![1].payload).toEqual({});
  });

  it('#901 — invalid JSON is refused HERE, without a pointless round trip', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked();

    await userEvent.type(await openEditor(), 'not json');
    await userEvent.click(screen.getByRole('button', { name: 'Complete this wait' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/was not completed/i);
    // The server would answer a framework 400 that the shared contract flattens to
    // "Malformed request" — so catching it here is what makes the message useful.
    expect(completeExternalWaitMock).not.toHaveBeenCalled();
  });

  it('#901 — a rejected body keeps the editor open, with what was typed intact', async () => {
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    completeExternalWaitMock.mockRejectedValue(new Error("missing declared output 'decision'"));
    await mountParked();

    await userEvent.type(await openEditor(), '{{"note": "wrong"}');
    await userEvent.click(screen.getByRole('button', { name: 'Complete this wait' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/missing declared output/);
    // A 422 means the node is STILL PARKED and the body is fixable — so the worst
    // possible response is to close the editor and make them type it again.
    expect(screen.getByRole('textbox', { name: /Callback body/ })).toHaveValue('{"note": "wrong"}');
  });

  it('#901 — Cancel puts focus back on the control that opened the editor', async () => {
    /* The trigger only EXISTS while the editor is closed, so at the moment Cancel
       runs its ref has already been nulled by its own unmount — restoring focus
       synchronously there is a guaranteed no-op, and the keyboard user lands on
       <body>. The restore has to wait until the trigger has mounted again. */
    listExternalWaitsMock.mockResolvedValue([WAIT]);
    await mountParked();

    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    const trigger = await screen.findByRole('button', { name: /^Complete wait for / });
    await vi.waitFor(() => expect(trigger).toHaveFocus());
  });

  it('#901 — an unrelated wait settling does NOT discard what is being typed', async () => {
    /* The direct collision between #901's editor and #900's freshness model:
       `PendingCallbacks` is keyed on the wait epoch, so ANY externalWait frame
       remounts it. Two parallel waits are all it takes — an external caller
       completes the first while the operator is mid-sentence on the second. The
       draft lives on the page, above the key, precisely so this remount cannot
       take it. */
    const OTHER = { ...WAIT, nodeId: 'approve2', attemptId: 'approve2#0' };
    listExternalWaitsMock.mockResolvedValue([WAIT, OTHER]);
    const first = parkedOn('waiting_external');
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'waiting' }),
      pipelineVersion: approvalDoc(),
    });
    useRunStreamMock.mockReturnValue(stream({ events: first }));
    const { rerender } = renderWithRouter(<RunDetailPage runId="run_1" />);
    await pendingList();

    const editors = screen.getAllByRole('button', { name: /^Complete wait for / });
    await userEvent.click(editors[1]!);
    await userEvent.type(screen.getByRole('textbox', { name: /Callback body/ }), 'half-typed');

    // The OTHER wait settles — a frame this operator did not cause.
    listExternalWaitsMock.mockResolvedValue([OTHER]);
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          ...first,
          envelope({
            type: 'externalWait.completed',
            runId: 'run_1',
            nodeId: 'approve',
            previousAttemptId: 'approve#0',
            outputs: {},
          }),
        ],
      }),
    );
    rerender(
      <MemoryRouter>
        <RunDetailPage runId="run_1" />
      </MemoryRouter>,
    );

    await vi.waitFor(() => expect(listExternalWaitsMock).toHaveBeenCalledTimes(2));
    // Survived the remount: still open, still holding the operator's own words.
    expect(await screen.findByRole('textbox', { name: /Callback body/ })).toHaveValue('half-typed');
  });
});

/**
 * U27 slice 1 (#930) — the run says what IT spent, not just each node.
 *
 * Asserted through the page rather than against `RunCostSummary` directly,
 * because three of the four things this surface refuses to do are decided by what
 * the PAGE hands it: whether the replay finished, whether the run has settled,
 * and what it reused. A component test would let each of those be whatever the
 * fixture said.
 */
describe('RunDetailPage — U27 the run says what it SPENT (#930)', () => {
  const metered = (fields: Record<string, unknown> = {}): EngineEvent =>
    ({
      type: 'activity.metered',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      meteringStatus: 'metered',
      ...fields,
    }) as EngineEvent;

  /** The run-level section, found by its own heading rather than by position. */
  const costSection = () => screen.getByRole('region', { name: 'Cost & usage' });

  async function renderRun(over: Partial<RunStreamState>, runOver: Partial<Run> = {}) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'success', finishedAt: 1_700_000_001_000, ...runOver }),
      pipelineVersion: version(),
    });
    useRunStreamMock.mockReturnValue(stream(over));
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=cost');
    await screen.findByRole('region', { name: 'Cost & usage' });
  }

  it('totals the whole run, naming its models and tokens', async () => {
    await renderRun({
      events: [
        envelope(metered({ inputTokens: 1200, outputTokens: 340, costEstimate: 0.0055 })),
        envelope(metered({ inputTokens: 800, outputTokens: 60, costEstimate: 0.0045 })),
      ],
    });
    const section = costSection();
    expect(within(section).getByText('$0.01')).toBeInTheDocument();
    expect(within(section).getByText('2,000 in · 400 out')).toBeInTheDocument();
    expect(within(section).getByText('claude-opus-4-8')).toBeInTheDocument();
  });

  it('never presents a run nobody could price as $0.00', async () => {
    await renderRun({ events: [envelope(metered({ inputTokens: 10, outputTokens: 5 }))] });
    const section = costSection();
    expect(within(section).getByText('Cost unknown')).toBeInTheDocument();
    expect(within(section).queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('describes a MIXED run truthfully — priced AND subscription exchanges', async () => {
    /* Unreachable per node (one connection per node for the whole immutable run)
       and ordinary per RUN. #866's wording called every such exchange priced. */
    await renderRun({
      events: [
        envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 })),
        envelope(
          metered({
            nodeId: 'never',
            attemptId: 'never#0',
            provider: 'agent_cli',
            model: 'claude-cli',
            meteringStatus: 'unpriced',
          }),
        ),
      ],
    });
    const section = costSection();
    expect(within(section).getByText('$0.02')).toBeInTheDocument();
    expect(within(section).getByText(/1 priced, and 1 a subscription or CLI call/)).toBeVisible();
    expect(within(section).queryByText(/all priced/)).not.toBeInTheDocument();
  });

  it('says the run is still spending while it is still going', async () => {
    await renderRun(
      { events: [envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }))] },
      { status: 'running', finishedAt: null },
    );
    expect(within(costSection()).getByText(/This run has not settled/)).toBeVisible();
  });

  it('renders the section even for a run that billed nothing', async () => {
    /* A run page that silently omits its cost section is indistinguishable from
       an app with no cost surface at all — unlike the drawer, which is a thing
       you opened deliberately. */
    await renderRun({ events: [] });
    expect(within(costSection()).getByText('No billed exchange')).toBeInTheDocument();
  });

  it('withholds the figure until the durable log has been fully replayed', async () => {
    /* A total folded from half a log is a manufactured authority: it would carry
       the confidence of a settled figure while being a floor of unknown depth. */
    await renderRun({
      phase: 'replaying',
      replayComplete: false,
      events: [envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }))],
    });
    const section = costSection();
    expect(within(section).getByText('Reading the run log…')).toBeInTheDocument();
    expect(within(section).queryByText('$0.02')).not.toBeInTheDocument();
  });

  it('says the log is INCOMPLETE when the stream closed mid-replay', async () => {
    /* `useRunStream` can reach `closed` mid-replay with no error shown, which is
       the case that would otherwise print a silently-truncated total. */
    await renderRun({
      phase: 'closed',
      replayComplete: false,
      events: [envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }))],
    });
    const section = costSection();
    expect(within(section).getByText(/ended before the whole log was read/)).toBeVisible();
    expect(within(section).queryByText('$0.02')).not.toBeInTheDocument();
  });

  it('says a RERUN’s total is incremental, naming what it reused', async () => {
    await renderRun(
      {
        events: [
          envelope({
            type: 'run.started',
            runId: 'run_1',
            pipelineVersionId: 'pv_1',
            params: {},
            rerunOf: 'run_source',
          }),
          envelope({
            type: 'run.reseeded',
            runId: 'run_1',
            sourceRunId: 'run_source',
            frontier: ['greet'],
            copiedOutputs: { greet: { status: 200 } },
            copiedContainers: {},
          }),
        ],
      },
      { rerunOf: 'run_source' },
    );
    const section = costSection();
    /* The all-copied rerun: nothing was billed, so a "did it spend anything"
       gate would have hidden the caveat in exactly the case it exists for. */
    expect(within(section).getByText('No billed exchange')).toBeInTheDocument();
    expect(within(section).getByText(/1 node was REUSED from run/)).toBeVisible();
    expect(
      within(section).getByText(/what the rerun spent, not what the result cost/),
    ).toBeVisible();
    /* #932 — and the reuse caveat carries the child boundary too. A copied call
       node re-executes nothing, so THIS run announces no child and the exclusion
       caveat says nothing; without this clause the spend those children hold
       would be named nowhere on the page. */
    expect(within(section).getByText(/on any sub-pipelines it called/)).toBeVisible();
    // The source run is reachable, not just quoted.
    expect(within(section).getByRole('link', { name: 'run_source' })).toHaveAttribute(
      'href',
      '/monitor/runs/run_source',
    );
  });

  it('says nothing about reuse on an ordinary run', async () => {
    await renderRun({
      events: [envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }))],
    });
    expect(within(costSection()).queryByText(/REUSED/)).not.toBeInTheDocument();
  });

  describe('#932 — the child runs the total excludes', () => {
    const callStarted = (childRunId: string, attemptId = 'call#0') =>
      envelope({
        type: 'call.started',
        runId: 'run_1',
        callNodeId: 'call',
        attemptId,
        childRunId,
      } as EngineEvent);

    it('states the exclusion and LINKS every child run', async () => {
      await renderRun({
        events: [
          envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 })),
          callStarted('run_child_a'),
        ],
      });
      const section = costSection();
      /* The figure is still this run's own spend — the point is that the sentence
         beside it now says so, instead of the total silently standing for the
         whole tree. */
      expect(within(section).getByText('$0.02')).toBeInTheDocument();
      /* The SINGULAR clause in full. Matching only up to the comma would leave
         "and each one ran" — a distributive quantifier over one item — free to
         ship, which is what it did until the FIT lens caught it. */
      expect(
        within(section).getByText(/called 1 sub-pipeline, and it ran as its own run/),
      ).toBeVisible();
      /* "and anything it called in turn" — children nest to `MAX_CALL_DEPTH`, so a
         reader who opens the linked run has still not found the whole exclusion. */
      expect(within(section).getByText(/anything it called in turn/)).toBeVisible();
      const link = within(section).getByRole('link', { name: 'run_child_a' });
      expect(link).toHaveAttribute('href', '/monitor/runs/run_child_a');
    });

    it('names both children of a call node that ran twice', async () => {
      await renderRun({
        events: [callStarted('run_child_a'), callStarted('run_child_b', 'call#1')],
      });
      const section = costSection();
      expect(
        within(section).getByText(/called 2 sub-pipelines, and each one ran as its own run/),
      ).toBeVisible();
      expect(within(section).getByRole('link', { name: 'run_child_a' })).toBeInTheDocument();
      expect(within(section).getByRole('link', { name: 'run_child_b' })).toBeInTheDocument();
    });

    it('says nothing about children on a run that spawned none', async () => {
      await renderRun({
        events: [envelope(metered({ inputTokens: 10, outputTokens: 5, costEstimate: 0.02 }))],
      });
      expect(within(costSection()).queryByText(/sub-pipeline/)).not.toBeInTheDocument();
    });

    it('does NOT claim an exclusion while the log is still being read', async () => {
      /* The caveat sits INSIDE the replay gate. `call.started` lands arbitrarily
         late in a log, so a truncated replay can hold a child the fold has not
         reached — and there is no figure to qualify anyway, since the gate's other
         branch says the total cannot be computed. Announcing "excludes 1 child
         run" here would attach a precise-sounding claim to a number that is not on
         screen. */
      await renderRun({
        events: [callStarted('run_child_a')],
        replayComplete: false,
        phase: 'closed',
      });
      const section = costSection();
      expect(within(section).getByText(/ended before the whole log was read/)).toBeVisible();
      expect(within(section).queryByText(/sub-pipeline/)).not.toBeInTheDocument();
    });
  });
});

/**
 * #1231 (U20 slice 1) — the child-run drill UP.
 *
 * `Run.parentRunId` has been on the schema and in `GET /api/runs/:id` since
 * #796 stamped it, and until this row nothing on the page read it: the word did
 * not appear in `RunDetailPage.tsx` at all. A child run was therefore
 * indistinguishable from any other run and there was no way back to the parent
 * that called it — the runs list's Child tab could say a run WAS a child and
 * never whose.
 *
 * Its own describe and its own six-line mount rather than borrowing: the two
 * helpers nearby are scoped to other suites and await other surfaces
 * (`renderRun` waits on the cost region, `mountWithStatus` on `pv_1`), so
 * reusing either would tie this row's tests to a section it has nothing to do
 * with.
 */
describe('RunDetailPage — the parent a child run was called by', () => {
  async function mountRun(overrides: Partial<Run> = {}) {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'success', finishedAt: 1_700_000_001_000, ...overrides }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  it('links up to the run that called this one', async () => {
    await mountRun({ parentRunId: 'run_parent', triggerId: null });
    expect(screen.getByText('Parent', { selector: 'dt' })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Parent run run_parent' });
    expect(link).toHaveAttribute('href', '/monitor/runs/run_parent');
    expect(link.textContent).toBe('run_parent');
    expectAccessibleNameContainsText(link);
  });

  // #1484 M2 — named by the parent's pipeline when `/detail` can name it.
  it('names the parent by its pipeline when it can', async () => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      triggeredByKind: 'call',
      parentPipelineName: 'Caller pipe',
      run: run({ status: 'success', parentRunId: 'run_parent', triggerId: null }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const link = await screen.findByRole('link', { name: 'Caller pipe' });
    expect(link).toHaveAttribute('href', '/monitor/runs/run_parent');
    expect(link).toHaveAttribute('title', 'run_parent');
    expect(screen.getByText('Execute pipeline', { exact: false })).toBeInTheDocument();
  });

  /* #1541 — and by the activity that called it, named as the PARENT's editor
     names it: against the parent's own version, not this run's. */
  it('names the activity in the parent that called this run', async () => {
    const child = {
      ...NAMES,
      triggeredByKind: 'call' as const,
      parentPipelineName: 'Caller pipe',
      parentActivityId: 'second',
      run: run({ status: 'success', parentRunId: 'run_parent', triggerId: null }),
      pipelineVersion: version(),
    };
    const parent = {
      ...NAMES,
      run: run({ id: 'run_parent', status: 'success' }),
      pipelineVersion: version({
        id: 'pv_parent',
        nodes: [
          { id: 'first', type: 'http_request', position: { x: 0, y: 0 }, config: {} },
          { id: 'second', type: 'http_request', position: { x: 240, y: 0 }, config: {} },
        ],
        edges: [],
      }),
    };
    getRunDetailMock.mockImplementation(async (id) => (id === 'run_parent' ? parent : child));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('link', { name: 'Caller pipe' });
    const parentFact = screen.getByText('Parent', { selector: 'dt' }).nextElementSibling;
    await waitFor(() => expect(parentFact).toHaveTextContent(/^Caller pipe · HTTP request 2$/));
  });

  it("names the calling activity by its id when the parent's version will not read", async () => {
    const child = {
      ...NAMES,
      triggeredByKind: 'call' as const,
      parentPipelineName: 'Caller pipe',
      parentActivityId: 'second',
      run: run({ status: 'success', parentRunId: 'run_parent', triggerId: null }),
      pipelineVersion: version(),
    };
    getRunDetailMock.mockImplementation(async (id) => {
      if (id === 'run_parent') throw new Error('409');
      return child;
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('link', { name: 'Caller pipe' });
    const parentFact = screen.getByText('Parent', { selector: 'dt' }).nextElementSibling;
    await waitFor(() => expect(parentFact).toHaveTextContent(/^Caller pipe · second$/));
  });

  /* The ABSENCE of the row is what "not a child" looks like — the same rule the
     `Rerun of` row above it already sets. A row reading "—" on every ordinary
     run would be noise on the one surface every run shares. */
  it('shows no lineage row on a run nothing called', async () => {
    await mountRun();
    expect(screen.queryByText('Parent', { selector: 'dt' })).not.toBeInTheDocument();
  });

  /* The header's Parent fact is gated on the run ROW alone, independently of the
     stream and the projection — so the way up still renders on the page's
     doc-resolution fallback, which is exactly when a failed run most needs
     reading. This pins that: the pipeline version fails to load and the link
     survives. */
  it('still offers the way up when the pipeline version will not resolve', async () => {
    getRunDetailMock.mockRejectedValue(new Error('nope'));
    vi.mocked(runsApi.getRun).mockResolvedValue(
      run({ status: 'failure', parentRunId: 'run_parent', triggerId: null }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByRole('link', { name: 'Parent run run_parent' })).toBeInTheDocument();
  });
});

describe('RunDetailPage — a running node shows its latest streamed value (#1299)', () => {
  const events = (terminal: boolean) => [
    envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      idempotent: true,
    }),
    envelope({
      type: 'node.output',
      runId: 'run_1',
      nodeId: 'greet',
      name: 'progress',
      value: { rowsRead: 1000, rowsInFlight: 1000, rowsFailed: 0 },
    }),
    ...(terminal
      ? [
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            outputs: {},
          }),
        ]
      : []),
  ];

  it('reads the tick on the activity run while it is running', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: events(false) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const status = cellOf(await activityRow('HTTP request 1'), 'Status');
    expect(status).toHaveTextContent('running');
    expect(status).toHaveTextContent(
      'progress: {"rowsRead":1000,"rowsInFlight":1000,"rowsFailed":0}',
    );
  });

  it('drops the tick once the attempt settles — the outputs are the truth', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: events(true) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(cellOf(await activityRow('HTTP request 1'), 'Status')).toHaveTextContent('success');
    expect(activityRunsSection()).not.toHaveTextContent(/rowsInFlight/);
  });
});

describe('RunDetailPage — a secure node says its output is withheld (#1312)', () => {
  const events = (terminal: boolean) => [
    envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      idempotent: true,
    }),
    // What `redactSecureEvent` leaves of a secure node's tick: name AND value.
    envelope({
      type: 'node.output',
      runId: 'run_1',
      nodeId: 'greet',
      name: '[redacted: secure]',
      value: '[redacted: secure]',
    }),
    ...(terminal
      ? [
          envelope({
            type: 'node.succeeded',
            runId: 'run_1',
            nodeId: 'greet',
            attemptId: 'greet#0',
            outputs: {},
          }),
        ]
      : []),
  ];

  it('says so on the running activity run, and never prints the marker', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: events(false) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const status = cellOf(await activityRow('HTTP request 1'), 'Status');
    expect(status).toHaveTextContent('output withheld: this node is secure');
    // The activity runs, not the raw event log below them, which shows the
    // recorded event verbatim by design.
    expect(activityRunsSection()).not.toHaveTextContent('[redacted: secure]');
  });

  it('says nothing streamed once the attempt has settled, and still never prints the marker', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: events(true) }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(cellOf(await activityRow('HTTP request 1'), 'Status')).toHaveTextContent('success');
    expect(activityRunsSection()).not.toHaveTextContent('output withheld');
    expect(activityRunsSection()).not.toHaveTextContent('[redacted: secure]');
  });
});

/**
 * RS6 — the rerun-history grouping: the DOWNWARD half of the lineage. `Rerun of`
 * walks from a rerun to its source; this row walks from a source to its reruns,
 * so a chain R1 → R2 → R3 is navigable in both directions. Direct reruns only —
 * each rerun's own page carries the next link.
 */
describe('RunDetailPage — the reruns of this run', () => {
  const listRunsMock = vi.mocked(runsApi.listRuns);

  async function mountRun() {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'failure', finishedAt: 1_700_000_001_000 }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: /^Test pipeline / });
  }

  function rerun(id: string): RunSummary {
    return {
      ...run({ id, status: 'running', triggerId: null, rerunOf: 'run_1' }),
      pipelineId: 'pipe_1',
      debug: false,
      pipelineName: 'P',
      pipelineVersion: 1,
      annotations: [],
      triggerName: null,
      triggeredByKind: 'rerun',
      parentPipelineName: null,
      parentActivityId: null,
      cost: computeRunCost([]),
      activities: null,
      rowsWritten: null,
      childRunCount: 0,
    } as RunSummary;
  }

  it("asks the server for this run's reruns, and links to each", async () => {
    listRunsMock.mockResolvedValue({ items: [rerun('run_3'), rerun('run_2')], nextCursor: null });
    await mountRun();
    expect(await screen.findByText('Reruns')).toBeInTheDocument();
    expect(listRunsMock).toHaveBeenCalledWith(
      { rerunOf: 'run_1' },
      undefined,
      expect.any(AbortSignal),
      RERUN_HISTORY_LIMIT,
    );
    const links = screen.getAllByRole('link', { name: /^Rerun run run_/ });
    // The server's order — newest first — is kept, not re-derived.
    expect(links.map((l) => l.textContent)).toEqual(['run_3', 'run_2']);
    expect(links[0]).toHaveAttribute('href', '/monitor/runs/run_3');
    expectAccessibleNameContainsText(links[0] as HTMLElement);
    expect(screen.queryByText(/newest/)).not.toBeInTheDocument();
  });

  /* The ABSENCE of the row is what "never rerun" looks like — the rule the
     `Rerun of` and `Parent` facts already set. */
  it('shows no row on a run nothing has rerun', async () => {
    listRunsMock.mockResolvedValue({ items: [], nextCursor: null });
    await mountRun();
    await vi.waitFor(() => expect(listRunsMock).toHaveBeenCalled());
    /* Asserting absence before the read SETTLES would pass whatever the row
       does with an empty page — let the load land first. */
    await act(async () => {
      await listRunsMock.mock.results.at(-1)?.value;
    });
    expect(screen.queryByText('Reruns')).not.toBeInTheDocument();
  });

  it('says the list is bounded when the server has more', async () => {
    listRunsMock.mockResolvedValue({ items: [rerun('run_2')], nextCursor: 'c1' });
    await mountRun();
    expect(
      await screen.findByText(`Showing the ${RERUN_HISTORY_LIMIT} newest reruns.`),
    ).toBeInTheDocument();
  });

  /* A failed read must not read as "no reruns" — that is the one thing hiding
     the row would say. Plain text, not an alert: the page already carries its
     own error regions, and a lineage lookup is not an event to announce. */
  it('says so when the reruns could not be loaded, without announcing it', async () => {
    listRunsMock.mockRejectedValue(new Error('boom'));
    await mountRun();
    const note = await screen.findByText("Couldn't load this run's reruns.");
    expect(note.closest('[role="alert"],[role="status"],[aria-live]')).toBeNull();
  });
});

/**
 * #844 V7 — the Variables section, through the PAGE, because the page decides
 * what it is handed: the bound version's declaration, the one projection (and
 * so whether replay finished), and whether the run has settled.
 */
describe('RunDetailPage — the run’s variables (#844 V7)', () => {
  const withVariables = () =>
    version({
      nodes: [
        {
          id: 's',
          type: 'set_variable',
          position: { x: 0, y: 0 },
          config: { variable: 'count', value: '5' },
        },
      ],
      edges: [],
      variables: [{ name: 'count', type: 'number', default: 0 }],
    });
  const section = () => screen.getByRole('region', { name: 'Variables' });

  /** `run.started` + the write, on the attempt the reducer assigned. */
  function writtenLog(): RunEvent[] {
    const started = envelope({
      type: 'run.started',
      runId: 'run_1',
      pipelineVersionId: 'pv_1',
      params: {},
    });
    const p = projectRun(withVariables(), [started]);
    const attemptId = p.ok ? p.state.nodes.s?.currentAttemptId : undefined;
    if (attemptId === undefined) throw new Error('fixture: `s` must be ready with an attempt');
    return [
      started,
      envelope({
        type: 'variable.set',
        runId: 'run_1',
        nodeId: 's',
        attemptId,
        name: 'count',
        value: 5,
      }),
    ];
  }

  it('shows the engine’s value, live while the run is going', async () => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'running' }),
      pipelineVersion: withVariables(),
    });
    useRunStreamMock.mockReturnValue(stream({ events: writtenLog() }));
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    await screen.findByRole('region', { name: 'Variables' });
    expect(
      within(section()).getByText('Current values, updated as the run writes them.'),
    ).toBeInTheDocument();
    expect(within(section()).getByRole('row', { name: /count Number 5/ })).toBeInTheDocument();
  });

  it('says the values are final once the run has settled', async () => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'success', finishedAt: 1_700_000_001_000 }),
      pipelineVersion: withVariables(),
    });
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          ...writtenLog(),
          envelope({ type: 'run.finished', runId: 'run_1', outcome: 'success' }),
        ],
        phase: 'closed',
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    await screen.findByRole('region', { name: 'Variables' });
    expect(within(section()).getByText('Final values.')).toBeInTheDocument();
  });

  it('shows no values from a half-replayed log, and says why', async () => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'running' }),
      pipelineVersion: withVariables(),
    });
    useRunStreamMock.mockReturnValue(stream({ events: writtenLog(), replayComplete: false }));
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    await screen.findByRole('region', { name: 'Variables' });
    expect(section().textContent).toContain('Variable values are unavailable.');
    expect(within(section()).queryByRole('table')).toBeNull();
  });

  it('says a pipeline that declares none has none, in place of the section', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    await screen.findByText('This pipeline declares no variables.');
    expect(screen.queryByRole('region', { name: 'Variables' })).toBeNull();
  });
});

/* #1484 OR35 M2 — the failure banner, wired through the page: what the log
   blames, its row from the activity runs, and the way to that row. */
describe('RunDetailPage — the failure banner', () => {
  const failedLog = [
    envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
    envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      idempotent: true,
    }),
    envelope({
      type: 'node.failed',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      error: 'boom',
      kind: 'permanent',
    }),
    envelope({
      type: 'run.finished',
      runId: 'run_1',
      outcome: 'failure',
      reason: 'node_failed:greet',
    }),
  ];
  const failedRow = activityRun({
    key: 'greet#0',
    nodeId: 'greet',
    activityId: 'greet',
    attemptId: 'greet#0',
    attempt: 1,
    status: 'failure',
    error: { message: 'boom', kind: 'permanent', code: null, connectionId: null },
  });

  beforeEach(() => {
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'failure', finishedAt: 1_700_000_001_000 }),
      pipelineVersion: version(),
    });
    vi.mocked(runsApi.getRunActivityRuns).mockResolvedValue({
      runId: 'run_1',
      basis: 'version',
      rows: [failedRow],
      groups: [],
    });
  });

  it('names the blamed activity and its error, and Show activity selects its row', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: failedLog, phase: 'closed' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const banner = await screen.findByRole('group', { name: 'Failure' });
    expect(banner).toHaveTextContent('Failed: HTTP request 1');
    await waitFor(() => expect(banner).toHaveTextContent('boom'));
    await userEvent.click(within(banner).getByRole('button', { name: 'Show activity' }));
    const current = document.querySelector('.activity-runs__table tr[aria-current="true"]');
    expect(current?.getAttribute('data-activity-id')).toBe('greet');
    // #1484 M2 — and opens it: the drawer, on that row, at its error.
    const drawer = document.getElementById('run-detail-drawer');
    expect(drawer).not.toBeNull();
    expect(current).toHaveAttribute('data-open', 'true');
    expect(within(drawer!).getByRole('tab', { name: 'Error', selected: true })).toBeVisible();
    expect(drawer).toHaveTextContent('boom');
  });

  /* #1541 — the rows are read after the stream, throttled, so for a moment
     they are older than the log. The banner waits for them rather than show a
     banner with no row (no Show activity) or an earlier attempt's error. */
  it('waits for the activity runs read at the newest event, then names the row', async () => {
    let answer!: (v: { runId: string; basis: 'version'; rows: ActivityRun[]; groups: [] }) => void;
    vi.mocked(runsApi.getRunActivityRuns).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    useRunStreamMock.mockReturnValue(stream({ events: failedLog, phase: 'closed' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: 'Test pipeline v1' });
    await waitFor(() => expect(runsApi.getRunActivityRuns).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'Failure' })).toBeNull();

    await act(async () =>
      answer({ runId: 'run_1', basis: 'version', rows: [failedRow], groups: [] }),
    );
    const banner = await screen.findByRole('group', { name: 'Failure' });
    expect(within(banner).getByRole('button', { name: 'Show activity' })).toBeVisible();
    // #1541 — and the way to the version that ran selects what failed in it.
    expect(within(banner).getByRole('link', { name: 'Open in editor' })).toHaveAttribute(
      'href',
      '/author/pipelines/pl_1?version=1&node=greet',
    );
  });

  it('says what failed without the rows once a hung read has held it long enough', async () => {
    vi.mocked(runsApi.getRunActivityRuns).mockImplementation(() => new Promise(() => {}));
    useRunStreamMock.mockReturnValue(stream({ events: failedLog, phase: 'closed' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: 'Test pipeline v1' });
    expect(screen.queryByRole('group', { name: 'Failure' })).toBeNull();
    const banner = await screen.findByRole(
      'group',
      { name: 'Failure' },
      { timeout: FAILURE_BANNER_HOLD_MS + 2_000 },
    );
    expect(banner).toHaveTextContent('Failed: HTTP request 1');
  });

  it('still names what failed when the activity runs will not read', async () => {
    vi.mocked(runsApi.getRunActivityRuns).mockRejectedValue(new Error('409'));
    useRunStreamMock.mockReturnValue(stream({ events: failedLog, phase: 'closed' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const banner = await screen.findByRole('group', { name: 'Failure' });
    expect(banner).toHaveTextContent('Failed: HTTP request 1');
  });

  it('waits for the replay before naming anything', async () => {
    useRunStreamMock.mockReturnValue(
      stream({ events: failedLog, phase: 'live', replayComplete: false }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('heading', { level: 1, name: 'Test pipeline v1' });
    expect(screen.queryByRole('group', { name: 'Failure' })).toBeNull();
  });

  it('a failed run whose log never says why still says it failed', async () => {
    useRunStreamMock.mockReturnValue(stream({ events: [], phase: 'closed' }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByRole('group', { name: 'Failure' })).toHaveTextContent('Run failed');
  });
});

describe('RunDetailPage — the activity run detail drawer (#1484 M2)', () => {
  const dispatch = (attemptId: string, file: string) =>
    envelope({
      type: 'node.dispatched',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId,
      idempotent: true,
      input: { text: `{"file":"${file}"}`, chars: 15 },
    });
  const log = [
    envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
    dispatch('greet#0', 'a.csv'),
    envelope({
      type: 'node.succeeded',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#0',
      outputs: { rows: 49 },
    }),
    dispatch('greet#1', 'b.csv'),
    envelope({
      type: 'node.succeeded',
      runId: 'run_1',
      nodeId: 'greet',
      attemptId: 'greet#1',
      outputs: { rows: 43 },
    }),
  ];
  const itemRow = (index: number, item: string) =>
    activityRun({
      key: `greet#${index}`,
      nodeId: 'greet',
      activityId: 'greet',
      containerId: 'each',
      attemptId: `greet#${index}`,
      attempt: 1,
      startedAt: 1_700_000_000_000 + index * 10,
      finishedAt: 1_700_000_000_005 + index * 10,
      durationMs: 5,
      iteration: { containerId: 'each', index, count: 2, item },
    });

  beforeEach(() => {
    getRunDetailMock.mockResolvedValue({ ...NAMES, run: run(), pipelineVersion: version() });
    vi.mocked(runsApi.getRunActivityRuns).mockResolvedValue({
      runId: 'run_1',
      basis: 'version',
      rows: [itemRow(0, 'a.csv'), itemRow(1, 'b.csv')],
      groups: [],
    });
    useRunStreamMock.mockReturnValue(stream({ events: log, phase: 'closed' }));
  });

  const openRow = async (index: number) => {
    await waitFor(() => expect(document.querySelectorAll('.activity-runs__open')).toHaveLength(2));
    const button = document.querySelectorAll<HTMLButtonElement>('.activity-runs__open')[index]!;
    await userEvent.click(button);
    return button;
  };

  it("shows the item clicked, with that item's own input and outputs", async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    const second = await openRow(1);
    const drawer = screen.getByRole('region', { name: 'Node HTTP request 1' });
    expect(drawer.closest('.run-drawer')).not.toBeNull();
    expect(drawer).toHaveTextContent('attempt 1 · Item 2 of 2 · b.csv');
    // #1449 — the kind of activity, off the bound doc like the name.
    expect(drawer.querySelector('.node-type')?.textContent).toBe('Type HTTP request http_request');
    expect(drawer).toHaveTextContent('b.csv');
    expect(
      within(drawer).getByRole('heading', { name: 'Outputs' }).closest('section'),
    ).toHaveTextContent(/rows.*43/);
    expect(drawer).not.toHaveTextContent('a.csv');
    expect(second).toHaveAttribute('aria-expanded', 'true');
    expect(drawer).toHaveFocus();

    await openRow(0);
    const first = screen.getByRole('region', { name: 'Node HTTP request 1' });
    expect(first).toHaveTextContent('Item 1 of 2 · a.csv');
    expect(first).not.toHaveTextContent('b.csv');
    expect(second).toHaveAttribute('aria-expanded', 'false');
  });

  it("keeps the operator's tab from row to row, and through a close", async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await openRow(1);
    const inputTab = () => screen.getByRole('tab', { name: 'Input' });
    expect(inputTab()).toHaveAttribute('aria-selected', 'false');
    await userEvent.click(inputTab());
    await openRow(0);
    expect(inputTab()).toHaveAttribute('aria-selected', 'true');
    expect(
      within(screen.getByRole('region', { name: /^Node / })).getByRole('tabpanel'),
    ).toHaveTextContent('a.csv');
    await userEvent.keyboard('{Escape}');
    await openRow(1);
    expect(inputTab()).toHaveAttribute('aria-selected', 'true');
  });

  it('closes on Escape and hands focus back to the row that opened it', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    // Swapped from another row first: the last drawer's cleanup must not leave
    // focus, and so the way back, on the row it was showing.
    await openRow(1);
    const button = await openRow(0);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Node / })).toBeNull();
    expect(button).toHaveFocus();
  });

  /* #1484 M2 — replaces "one panel with the Nodes table drill-in": that table
     and its inline drill-in are gone, so the drawer is the page's only panel. */
  it('is the only node panel on the page: there is no Nodes table drill-in beside it', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await openRow(1);
    expect(screen.getAllByRole('region', { name: /^Node / })).toHaveLength(1);
    expect(document.querySelector('.run-drawer')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: 'Nodes' })).toBeNull();
    expect(document.querySelector('.node-drill-in')).toBeNull();
  });
});

/* #1484 OR35 M2 — the run's views below the activity runs are tabs, with the
   open one in the URL. */
describe('RunDetailPage — the run views as tabs (#1484 M2)', () => {
  const tabs = () => screen.getByRole('tablist', { name: 'Run views' });
  const VIEWS = RunDetailTabSchema.options.map((tab) => RUN_DETAIL_TAB_LABELS[tab]);
  /** The open tab's name. (Fluent repeats a tab's label in a hidden sizer, so
   * names are matched, not read off `textContent`.) */
  const selectedTab = () =>
    VIEWS.filter(
      (name) => within(tabs()).getByRole('tab', { name }).getAttribute('aria-selected') === 'true',
    );

  it('lists the views in the ticket’s order and opens on the Gantt', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />);
    await screen.findByRole('tablist', { name: 'Run views' });
    expect(within(tabs()).getAllByRole('tab')).toEqual(
      VIEWS.map((name) => within(tabs()).getByRole('tab', { name })),
    );
    expect(selectedTab()).toEqual(['Gantt']);
    expect(screen.getByText('No activity has started.')).toBeVisible();
  });

  it('says why the Gantt is empty while the run’s history is still loading', async () => {
    useRunStreamMock.mockReturnValue(stream({ replayComplete: false }));
    renderWithRouter(<RunDetailPage runId="run_1" />);
    expect(await screen.findByText('Loading this run’s history…')).toBeVisible();
    expect(screen.queryByText('No activity has started.')).toBeNull();
  });

  it('opens on the tab the URL names, and writes the one chosen back to it', async () => {
    const { router } = renderWithDataRouter(<RunDetailPage runId="run_1" />, '/?rdTab=cost');
    await screen.findByRole('tablist', { name: 'Run views' });
    expect(selectedTab()).toEqual(['Cost']);
    expect(screen.getByRole('region', { name: 'Cost & usage' })).toBeVisible();

    await userEvent.click(within(tabs()).getByRole('tab', { name: 'Events' }));
    expect(new URLSearchParams(router.state.location.search).get('rdTab')).toBe('events');
    expect(screen.queryByRole('region', { name: 'Cost & usage' })).toBeNull();
    expect(screen.getByText('No events yet.')).toBeVisible();

    // The default is not written, so the plain run link comes back.
    await userEvent.click(within(tabs()).getByRole('tab', { name: 'Gantt' }));
    expect(router.state.location.search).toBe('');
  });

  it('mounts the graph only while its tab is open', async () => {
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=graph');
    expect(await screen.findByTestId('run-canvas')).toBeVisible();
    await userEvent.click(within(tabs()).getByRole('tab', { name: 'Gantt' }));
    expect(screen.queryByTestId('run-canvas')).toBeNull();
  });

  it('says the run read no globals, once it has started', async () => {
    useRunStreamMock.mockReturnValue(
      stream({
        events: [
          envelope({ type: 'run.started', runId: 'run_1', pipelineVersionId: 'pv_1', params: {} }),
        ],
      }),
    );
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    expect(await screen.findByText('This run read no global parameters.')).toBeVisible();
  });

  it('says nothing about globals for a run that never started: it has no snapshot', async () => {
    // A skipped run: settled, its projection ready, and no `run.started`.
    getRunDetailMock.mockResolvedValue({
      ...NAMES,
      run: run({ status: 'skipped', finishedAt: 1_700_000_001_000 }),
      pipelineVersion: version(),
    });
    renderWithRouter(<RunDetailPage runId="run_1" />, '/?rdTab=variables');
    expect(await screen.findByText('This pipeline declares no variables.')).toBeVisible();
    expect(screen.queryByText('This run read no global parameters.')).toBeNull();
  });
});
