import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUICK_ACTION_PARAM } from '../lib/quickAction';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  computeRunCost,
  type Pipeline,
  type PipelineSummary,
  type PipelineVersionHistoryItem,
} from '@autonomy-studio/shared';
import { PipelinesPage } from './PipelinesPage';
import { ApiError } from '../api/client';
import { createPipelinesStore } from '../stores/pipelinesStore';
import { createUiStore } from '../stores/uiStore';
import { renderWithDataRouter, renderWithRouter } from '../testing/renderWithRouter';
import { chooseRowAction, closeRowMenu } from '../testing/rowActions';
import { answerConfirm, pressInConfirm, setConfirmName } from '../testing/confirmDialog';
import * as pipelinesApi from '../api/pipelines';
import * as downloadApi from '../api/download';
import * as portabilityApi from '../api/portability';
import * as workspaceGitApi from '../api/workspaceGit';
import * as demoApi from '../api/demo';

// Mock only the network layer. Since U4 the LIST lives in `pipelinesStore`, so
// each case gets its own store — the app's singleton is shared with the Factory
// resources pane, and a shared store shared across test cases leaks state.
vi.mock('../api/demo', async () => (await import('../testing/apiModuleMocks')).demoModuleMock());

vi.mock('../api/pipelines', async (importActual) => {
  const actual = await importActual<typeof import('../api/pipelines')>();
  return {
    ...actual,
    listPipelines: vi.fn(),
    newPipeline: vi.fn(),
    deletePipeline: vi.fn(),
    listPipelineDependents: vi.fn(),
    // #1058 — the archive half. `archiveConfirmMessage` is deliberately NOT
    // mocked: it is a pure builder and the confirm text is part of what the
    // page owes the operator, so the real one runs.
    archivePipeline: vi.fn(),
    restorePipeline: vi.fn(),
    listArchivedPipelines: vi.fn(),
    listPipelineVersionStates: vi.fn(),
    listPipelineSummaries: vi.fn(),
    listPipelineVersions: vi.fn(),
    runPipelineVersion: vi.fn(),
    duplicatePipeline: vi.fn(),
  };
});
vi.mock('../api/workspaceGit', async (importActual) => ({
  ...(await importActual<typeof import('../api/workspaceGit')>()),
  getWorkspaceGit: vi.fn(),
  readWorkspaceGitSync: vi.fn(),
}));

// The real `downloadTextFile` clicks an anchor, which jsdom follows on the
// NEXT TICK (its `_cannotNavigate` is always false for an `<a>`, whatever the
// `download` attribute says) and then reports as an unimplemented-navigation
// error — attributed to whichever test happens to be running by then. The
// helper's own behaviour is covered directly in `api/download.test.ts`; here
// only the fact that the page calls it, with what, is under test.
vi.mock('../api/download', async (importActual) => ({
  ...(await importActual<typeof import('../api/download')>()),
  downloadTextFile: vi.fn(),
}));
vi.mock('../api/portability', async (importActual) => ({
  ...(await importActual<typeof import('../api/portability')>()),
  exportPipeline: vi.fn(),
  exportPipelines: vi.fn(),
}));

const listMock = vi.mocked(pipelinesApi.listPipelines);
const createMock = vi.mocked(pipelinesApi.newPipeline);
const deleteMock = vi.mocked(pipelinesApi.deletePipeline);
const dependentsMock = vi.mocked(pipelinesApi.listPipelineDependents);
const NO_DEPENDENTS = {
  hasRuns: false,
  debugRunsOnly: false,
  debugRetentionDays: 7,
  triggers: [],
  callers: [],
  dynamicCallers: [],
};
const archiveMock = vi.mocked(pipelinesApi.archivePipeline);
const restoreMock = vi.mocked(pipelinesApi.restorePipeline);
const listArchivedMock = vi.mocked(pipelinesApi.listArchivedPipelines);
const downloadMock = vi.mocked(downloadApi.downloadTextFile);
const exportMock = vi.mocked(portabilityApi.exportPipeline);
const bundleMock = vi.mocked(portabilityApi.exportPipelines);
const statesMock = vi.mocked(pipelinesApi.listPipelineVersionStates);
const summariesMock = vi.mocked(pipelinesApi.listPipelineSummaries);
const versionsMock = vi.mocked(pipelinesApi.listPipelineVersions);
const runMock = vi.mocked(pipelinesApi.runPipelineVersion);
const duplicateMock = vi.mocked(pipelinesApi.duplicatePipeline);
const gitMock = vi.mocked(workspaceGitApi.getWorkspaceGit);
const syncMock = vi.mocked(workspaceGitApi.readWorkspaceGitSync);

function pipeline(overrides: Partial<Pipeline> = {}): Pipeline {
  return {
    id: 'pl_1',
    resourceId: 'res_pl1',
    ownerId: 'local',
    name: 'My pipeline',
    concurrency: null,
    folder: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** The page under a router (its Open control is a `<Link>`), on a fresh store. */
function renderPage() {
  // A data router: an open drawer with typed input holds route changes (#1396).
  return renderWithDataRouter(
    <PipelinesPage store={createPipelinesStore()} />,
    '/author/pipelines',
  );
}

beforeEach(() => {
  listMock.mockResolvedValue([]);
  createMock.mockResolvedValue(pipeline());
  deleteMock.mockResolvedValue(undefined);
  dependentsMock.mockResolvedValue(NO_DEPENDENTS);
  archiveMock.mockResolvedValue(pipeline({ archived: true }));
  restoreMock.mockResolvedValue(pipeline());
  listArchivedMock.mockResolvedValue([]);
  downloadMock.mockReset();
  exportMock.mockReset();
  exportMock.mockResolvedValue('{"kind":"pipeline"}');
  bundleMock.mockReset();
  bundleMock.mockResolvedValue('{"kind":"bundle"}');
  statesMock.mockResolvedValue([]);
  summariesMock.mockResolvedValue([]);
  gitMock.mockResolvedValue(null);
  syncMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A load whose completion moment this test controls. Both archived-load race
 * tests below turn on applying loads in COMPLETION order rather than issue
 * order, which is only expressible by holding one open.
 */
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('PipelinesPage', () => {
  it('shows the empty state after loading', async () => {
    renderPage();
    expect(await screen.findByText(/No pipelines yet/i)).toBeInTheDocument();
  });

  it('lists pipelines from the API', async () => {
    listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
    renderPage();
    expect(await screen.findByText('Nightly digest')).toBeInTheDocument();
  });

  /** #1569 OR37 — the grid's row facts and its URL sort. */
  describe('grid', () => {
    const summary = (pipelineId: string, over: Partial<PipelineSummary> = {}): PipelineSummary => ({
      pipelineId,
      lastRun: null,
      window: {
        days: 7,
        runs: 0,
        succeeded: 0,
        failed: 0,
        successRate: null,
        p50Ms: null,
        p95Ms: null,
        cost: computeRunCost([]),
      },
      recent: [],
      triggers: { total: 0, enabled: 0, items: [] },
      nextFireAt: null,
      activities: null,
      modifiedAt: 1,
      description: '',
      annotations: [],
      ...over,
    });
    const rowNames = () =>
      screen
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getAllByRole('link')[0]!.textContent);

    it('shows last run, success %, triggers and the folder — and no Version column', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly', folder: 'ETL' })]);
      summariesMock.mockResolvedValue([
        summary('pl_1', {
          lastRun: { runId: 'run_9', status: 'failure', startedAt: 5, finishedAt: 9 },
          window: {
            days: 7,
            runs: 5,
            succeeded: 3,
            failed: 1,
            successRate: 0.75,
            p50Ms: 1,
            p95Ms: 2,
            cost: computeRunCost([]),
          },
          triggers: {
            total: 2,
            enabled: 1,
            items: [
              { id: 't1', name: 'Hourly', mode: 'schedule', enabled: true },
              { id: 't2', name: 'Spare', mode: 'manual', enabled: false },
            ],
          },
        }),
      ]);
      renderPage();
      const row = await screen.findByRole('row', { name: /Nightly/ });
      await within(row).findByText('75%');
      expect(within(row).getByText('ETL /')).toBeInTheDocument();
      expect(within(row).getByRole('link', { name: /failure/ })).toHaveAttribute(
        'href',
        expect.stringContaining('run_9'),
      );
      expect(within(row).getByText('1 active / 2')).toHaveAttribute(
        'title',
        'Hourly · Schedule\nSpare · Manual (off)',
      );
      const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
      expect(headers.some((h) => /version/i.test(h ?? ''))).toBe(false);
    });

    /** #1400 OR9 S3 — the last outcomes as a sparkline, and the window's cost. */
    it('draws the recent outcomes as a sparkline and the window cost', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
      summariesMock.mockResolvedValue([
        summary('pl_1', {
          recent: [
            { runId: 'r1', status: 'success' },
            { runId: 'r2', status: 'failure' },
            { runId: 'r3', status: 'cancelled' },
            { runId: 'r4', status: 'success' },
          ],
          window: {
            ...summary('pl_1').window,
            cost: {
              ...computeRunCost([]),
              totalCostEstimate: 1.5,
              responseCount: 3,
              pricedResponseCount: 3,
            },
          },
        }),
      ]);
      // Both are in the column picker, not the default set: this viewer shows
      // every column, on a store of its own.
      const ui = createUiStore(undefined);
      ui.getState().setPipelinesGridHidden([]);
      renderWithDataRouter(
        <PipelinesPage store={createPipelinesStore()} ui={ui} />,
        '/author/pipelines',
      );
      const row = await screen.findByRole('row', { name: /Nightly/ });
      const spark = await within(row).findByRole('img', { name: /Last 4 finished runs/ });
      expect(spark).toHaveAccessibleName(
        'Last 4 finished runs, oldest first: success, failure, cancelled, success',
      );
      // A shape per outcome, not colour alone: up, down, or a dot.
      expect(
        Array.from(spark.querySelectorAll('[data-outcome]')).map((m) =>
          m.getAttribute('data-outcome'),
        ),
      ).toEqual(['up', 'down', 'neutral', 'up']);
      expect(within(row).getByText('$1.50')).toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: /Cost \(7d\)/ })).toBeInTheDocument();
    });

    it('a pipeline with no finished run and no spend reads as a dash, not a zero', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Fresh' })]);
      summariesMock.mockResolvedValue([summary('pl_1')]);
      renderWithDataRouter(
        <PipelinesPage store={createPipelinesStore()} />,
        '/author/pipelines?sort=cost',
      );
      const row = await screen.findByRole('row', { name: /Fresh/ });
      await waitFor(() =>
        expect(within(row).getByTitle('No billed exchange in the last 7 days')).toHaveTextContent(
          '—',
        ),
      );
      expect(within(row).queryByRole('img', { name: /finished runs/ })).toBeNull();
    });

    it('sorts by a header, newest last run first, never-run rows last', async () => {
      listMock.mockResolvedValue([
        pipeline({ id: 'pl_1', name: 'Alpha' }),
        pipeline({ id: 'pl_2', resourceId: 'res_2', name: 'Beta' }),
        pipeline({ id: 'pl_3', resourceId: 'res_3', name: 'Gamma' }),
      ]);
      const run = (startedAt: number) => ({
        runId: `r${String(startedAt)}`,
        status: 'success' as const,
        startedAt,
        finishedAt: startedAt,
      });
      summariesMock.mockResolvedValue([
        summary('pl_1', { lastRun: run(10) }),
        summary('pl_2'),
        summary('pl_3', { lastRun: run(20) }),
      ]);
      renderPage();
      await screen.findAllByText('success');
      expect(rowNames()).toEqual(['Alpha', 'Beta', 'Gamma']);
      // The header's button, not the filter bar's "Last run: All" menu.
      fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /Last run/ }));
      expect(rowNames()).toEqual(['Gamma', 'Alpha', 'Beta']);
      expect(screen.getByRole('columnheader', { name: /Last run/ })).toHaveAttribute(
        'aria-sort',
        'descending',
      );
    });

    /** #1569 OR37 slice 2 — the filter bar. */
    describe('filter bar', () => {
      const failed = { runId: 'rf', status: 'failure' as const, startedAt: 5, finishedAt: 6 };
      const ok = { runId: 'ro', status: 'success' as const, startedAt: 5, finishedAt: 6 };
      const seed = () => {
        listMock.mockResolvedValue([
          pipeline({ id: 'pl_1', name: 'Alpha', folder: 'ETL' }),
          pipeline({ id: 'pl_2', resourceId: 'res_2', name: 'Beta' }),
          pipeline({ id: 'pl_3', resourceId: 'res_3', name: 'Gamma' }),
        ]);
        summariesMock.mockResolvedValue([
          summary('pl_1', { lastRun: ok, description: 'Loads the orders feed' }),
          summary('pl_2', { lastRun: failed, annotations: ['finance'] }),
          summary('pl_3'),
        ]);
      };
      const renderAt = (query: string) =>
        renderWithRouter(
          <PipelinesPage store={createPipelinesStore()} />,
          `/author/pipelines${query}`,
        );

      it('filters by last run from the URL, and Clear brings every row back', async () => {
        seed();
        const user = userEvent.setup();
        renderAt('?last=failure');
        await screen.findByRole('button', { name: /^Last run: failure/ });
        await waitFor(() => expect(rowNames()).toEqual(['Beta']));
        await user.click(screen.getByRole('button', { name: 'Clear filters' }));
        await waitFor(() => expect(rowNames()).toEqual(['Alpha', 'Beta', 'Gamma']));
      });

      it('picks several last-run statuses from the menu, never-run included', async () => {
        seed();
        const user = userEvent.setup();
        renderAt('');
        await screen.findAllByText('failure');
        await user.click(screen.getByRole('button', { name: /^Last run: All/ }));
        await user.click(await screen.findByRole('menuitemcheckbox', { name: 'failure' }));
        await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Never run' }));
        await waitFor(() => expect(rowNames()).toEqual(['Beta', 'Gamma']));
      });

      it('searches description and annotations, and narrows by folder', async () => {
        seed();
        renderAt('?q=orders');
        await waitFor(() => expect(rowNames()).toEqual(['Alpha']));
        cleanup();
        seed();
        renderAt('?q=FINANCE');
        await waitFor(() => expect(rowNames()).toEqual(['Beta']));
        cleanup();
        seed();
        renderAt(`?folder=${encodeURIComponent('/')}`);
        await waitFor(() => expect(rowNames()).toEqual(['Beta', 'Gamma']));
      });

      it('says a filter is loading its facts — not "no match" — while the summaries are unread', async () => {
        seed();
        const pending = deferred<PipelineSummary[]>();
        summariesMock.mockReturnValue(pending.promise);
        renderAt('?last=failure');
        expect(await screen.findByText('Loading run facts…')).toBeInTheDocument();
        expect(screen.queryByText(/No pipelines match/)).not.toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        pending.resolve([summary('pl_2', { lastRun: failed })]);
        await waitFor(() => expect(rowNames()).toEqual(['Beta']));
        expect(screen.queryByText('Loading run facts…')).not.toBeInTheDocument();
      });

      // #1586 — the toolbar's Export takes exactly the rows on screen, in
      // their order, and waits rather than export a list it cannot vouch for.
      const exportButton = () => screen.getByRole('button', { name: 'Export' });

      it('exports the SHOWN rows, in order, as one file', async () => {
        seed();
        const user = userEvent.setup();
        renderAt('?last=failure,never');
        await waitFor(() => expect(rowNames()).toEqual(['Beta', 'Gamma']));
        await user.click(exportButton());
        await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));
        expect(bundleMock).toHaveBeenCalledWith(['pl_2', 'pl_3']);
        expect(downloadMock).toHaveBeenCalledWith(
          expect.stringMatching(/^pipelines-\d{8}-\d{6}Z\.json$/),
          '{"kind":"bundle"}',
        );
      });

      it('waits while the facts a filter needs are unread — a held-back list is not the shown one', async () => {
        seed();
        const pending = deferred<PipelineSummary[]>();
        summariesMock.mockReturnValue(pending.promise);
        const user = userEvent.setup();
        renderAt('?last=failure');
        await screen.findByText('Loading run facts…');
        expect(exportButton()).toHaveAttribute('aria-disabled', 'true');
        expect(exportButton()).toHaveAttribute('title', 'Waiting for the list to load');
        await user.click(exportButton());
        expect(bundleMock).not.toHaveBeenCalled();
        pending.resolve([summary('pl_2', { lastRun: failed })]);
        await waitFor(() => expect(exportButton()).toHaveAttribute('aria-disabled', 'false'));
        expect(exportButton()).toHaveAttribute(
          'title',
          'Export the 1 shown as one importable file',
        );
      });

      it('says the facts failed, rather than waiting for ever', async () => {
        seed();
        summariesMock.mockRejectedValue(new Error('down'));
        renderAt('?last=failure');
        await screen.findByText(/Could not read the run facts/);
        expect(exportButton()).toHaveAttribute(
          'title',
          'The run facts these filters need failed to load',
        );
      });

      it('re-reads the list when the export names a pipeline that is gone', async () => {
        seed();
        bundleMock.mockRejectedValue(new ApiError(404, 'pipeline pl_2 not found'));
        const user = userEvent.setup();
        renderAt('');
        await waitFor(() => expect(rowNames()).toEqual(['Alpha', 'Beta', 'Gamma']));
        const loads = listMock.mock.calls.length;
        await user.click(exportButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'the list was out of date and has been reloaded',
        );
        await waitFor(() => expect(listMock.mock.calls.length).toBeGreaterThan(loads));
      });

      it('says when nothing is shown, and reports a refused export', async () => {
        seed();
        bundleMock.mockRejectedValue(new Error('too big'));
        const user = userEvent.setup();
        renderAt('?q=nothing-matches-this');
        await screen.findByText(/No pipelines match/);
        expect(exportButton()).toHaveAttribute('title', 'No pipelines shown');
        cleanup();
        seed();
        renderAt('');
        await waitFor(() => expect(rowNames()).toEqual(['Alpha', 'Beta', 'Gamma']));
        await user.click(exportButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'Could not export 3 pipelines: too big',
        );
        expect(downloadMock).not.toHaveBeenCalled();
      });

      it('holds a search back while the descriptions are unread, showing the name matches', async () => {
        seed();
        const pending = deferred<PipelineSummary[]>();
        summariesMock.mockReturnValue(pending.promise);
        renderAt('?q=orders');
        // "orders" is only in Alpha's description: no claim of "no match" yet.
        expect(await screen.findByText('Loading run facts…')).toBeInTheDocument();
        expect(screen.queryByText(/No pipelines match/)).not.toBeInTheDocument();
        pending.resolve([summary('pl_1', { description: 'Loads the orders feed' })]);
        await waitFor(() => expect(rowNames()).toEqual(['Alpha']));
      });

      it('says a failed facts read failed, rather than loading for ever', async () => {
        seed();
        summariesMock.mockRejectedValue(new Error('down'));
        renderAt('?last=failure');
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'Could not read the run facts these filters need.',
        );
        expect(screen.queryByText('Loading run facts…')).not.toBeInTheDocument();
        expect(screen.queryByText(/No pipelines match/)).not.toBeInTheDocument();
      });

      it('keeps the bar, and its Clear, while the list reloads', async () => {
        seed();
        const store = createPipelinesStore();
        renderWithRouter(<PipelinesPage store={store} />, '/author/pipelines?q=alpha');
        await waitFor(() => expect(rowNames()).toEqual(['Alpha']));
        const reload = deferred<Pipeline[]>();
        listMock.mockReturnValueOnce(reload.promise);
        void store.getState().refresh();
        await waitFor(() => expect(store.getState().status).toBe('loading'));
        expect(screen.getByRole('button', { name: 'Clear filters' })).toBeInTheDocument();
        reload.resolve([pipeline({ id: 'pl_1', name: 'Alpha', folder: 'ETL' })]);
      });

      it('says no pipeline matches once the facts are read', async () => {
        seed();
        renderAt('?last=cancelled');
        expect(await screen.findByText('No pipelines match the filters.')).toBeInTheDocument();
      });

      it('keeps Archived reachable when every pipeline is archived, and draws only Name and Modified there', async () => {
        const user = userEvent.setup();
        listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
        renderAt('');
        await screen.findByText(/No pipelines yet/i);
        await user.click(screen.getByRole('button', { name: 'Archived' }));
        expect(await screen.findByText('Retired')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Archived' })).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        expect(
          // (Name carries the sort arrow.)
          screen
            .getAllByRole('columnheader')
            .map((h) => h.textContent?.replace(/[▲▼]/g, '').trim()),
        ).toEqual(['Name', 'Modified', 'Actions']);
        // The run filters are not drawn where there are no run facts.
        expect(screen.queryByRole('button', { name: /^Last run:/ })).not.toBeInTheDocument();
        expect(screen.queryByText(/No pipelines yet/i)).not.toBeInTheDocument();
      });

      it('opens the archived view from a link', async () => {
        listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
        renderAt('?archived=1');
        expect(await screen.findByText('Retired')).toBeInTheDocument();
        expect(listArchivedMock).toHaveBeenCalledTimes(1);
      });
    });
    /** #1569 OR37 slice 7 — the row opens the editor; ⋯ runs it, opens its runs. */
    describe('row actions', () => {
      const v2 = {
        id: 'pv_2',
        pipelineId: 'pl_1',
        resourceId: 'res_pl1',
        version: 2,
        nodeCount: 0,
        edgeCount: 0,
        containerCount: 0,
        params: [{ name: 'region', type: 'string', required: false, default: 'eu' }],
        outputCount: 0,
        createdAt: 0,
      } as unknown as PipelineVersionHistoryItem;
      const v1 = {
        ...v2,
        id: 'pv_1',
        version: 1,
        params: [],
      } as unknown as PipelineVersionHistoryItem;
      const seedRan = () => {
        listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
        summariesMock.mockResolvedValue([
          summary('pl_1', {
            lastRun: { runId: 'run_9', status: 'success', startedAt: 5, finishedAt: 9 },
            triggers: {
              total: 1,
              enabled: 1,
              items: [{ id: 't1', name: 'Hourly', mode: 'schedule', enabled: true }],
            },
          }),
        ]);
      };
      const path = (router: ReturnType<typeof renderPage>['router']) =>
        `${router.state.location.pathname}${router.state.location.search}`;

      it('opens the editor from a click on the row, but not from its own controls', async () => {
        seedRan();
        const user = userEvent.setup();
        const { router } = renderPage();
        const cell = await screen.findByText('1 active / 1');
        await user.click(screen.getByRole('button', { name: 'Actions for Nightly' }));
        await closeRowMenu(user);
        expect(path(router)).toBe('/author/pipelines');
        // A plain cell is the row.
        await user.click(within(cell.closest('tr')!).getAllByRole('cell')[2]!);
        expect(path(router)).toBe('/author/pipelines/pl_1');
      });

      it("a link in the row goes where it says, and the row's click does not follow it", async () => {
        seedRan();
        const user = userEvent.setup();
        const { router } = renderPage();
        await user.click(await screen.findByRole('link', { name: '1 active / 1 triggers' }));
        await waitFor(() => expect(path(router)).toBe('/manage/triggers?pipeline=pl_1'));
        await new Promise((r) => setTimeout(r, 30));
        expect(path(router)).toBe('/manage/triggers?pipeline=pl_1');
      });

      it("links the Triggers count to the pipeline's triggers", async () => {
        seedRan();
        renderPage();
        expect(await screen.findByRole('link', { name: '1 active / 1 triggers' })).toHaveAttribute(
          'href',
          '/manage/triggers?pipeline=pl_1',
        );
      });

      it('⋯ Runs opens the Monitor filtered to the pipeline; Open last run opens its run', async () => {
        seedRan();
        const user = userEvent.setup();
        const { router } = renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Runs');
        await waitFor(() => expect(path(router)).toBe('/monitor/runs?pipeline=pl_1'));
        // …and stays there: the menu item's click is not also the row's.
        await new Promise((r) => setTimeout(r, 30));
        expect(path(router)).toBe('/monitor/runs?pipeline=pl_1');
        await act(() => router.navigate('/author/pipelines'));
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Open last run');
        await waitFor(() => expect(path(router)).toBe('/monitor/runs/run_9'));
      });

      it('offers no Open last run for a pipeline that has never run', async () => {
        listMock.mockResolvedValue([pipeline({ name: 'Fresh' })]);
        summariesMock.mockResolvedValue([summary('pl_1')]);
        const user = userEvent.setup();
        const { router } = renderPage();
        await waitFor(() => expect(summariesMock).toHaveBeenCalled());
        const item = await chooseRowAction(user, 'Fresh', 'Open last run');
        expect(item).toHaveAttribute('aria-disabled', 'true');
        expect(path(router)).toBe('/author/pipelines');
      });

      it('Trigger now runs the LATEST version with the typed params, then says so', async () => {
        seedRan();
        // Oldest first: the latest is picked by number, not by position.
        versionsMock.mockResolvedValue([v1, v2]);
        runMock.mockResolvedValue({ outcome: 'started', runId: 'run_10' } as never);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        const before = summariesMock.mock.calls.length;
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        const drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        expect(await drawer.findByText('v2 · latest')).toBeInTheDocument();
        const region = drawer.getByLabelText('region');
        expect(region).toHaveValue('eu');
        await user.clear(region);
        await user.type(region, 'us');
        await user.click(drawer.getByRole('button', { name: 'Start run' }));
        await waitFor(() =>
          expect(runMock).toHaveBeenCalledWith('pl_1', {
            pipelineVersionId: 'pv_2',
            params: { region: 'us' },
          }),
        );
        // Said in the drawer, which stays open: the grid beside it does not move.
        const notice = drawer.getByRole('status');
        await waitFor(() => expect(notice).toHaveTextContent('Started v2 · Open run'));
        expect(within(notice).getByRole('link', { name: 'Open run' })).toHaveAttribute(
          'href',
          '/monitor/runs/run_10',
        );
        // What was typed has been used: Done does not ask.
        await user.click(drawer.getByRole('button', { name: 'Done' }));
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: /Trigger now/ })).not.toBeInTheDocument(),
        );
        // The row's facts are read again: its last run just changed.
        await waitFor(() => expect(summariesMock.mock.calls.length).toBeGreaterThan(before));
      });

      it('keeps a value typed while the start is in flight, and still asks for it', async () => {
        seedRan();
        versionsMock.mockResolvedValue([v2]);
        const pending = deferred<Awaited<ReturnType<typeof pipelinesApi.runPipelineVersion>>>();
        runMock.mockReturnValue(pending.promise);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        const drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        const region = await drawer.findByLabelText('region');
        await user.click(drawer.getByRole('button', { name: 'Start run' }));
        await waitFor(() => expect(runMock).toHaveBeenCalled());
        await user.type(region, '-2');
        await act(async () => {
          pending.resolve({ outcome: 'started', runId: 'run_11' } as never);
          await pending.promise;
        });
        await waitFor(() => expect(drawer.getByRole('status')).toHaveTextContent('Started v2'));
        // The start used `eu`; `eu-2` was typed after it, so it is kept, and unsaved.
        expect(region).toHaveValue('eu-2');
        await user.click(drawer.getByRole('button', { name: 'Done' }));
        expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
      });

      it('Trigger now puts focus on Start for a pipeline with no params', async () => {
        seedRan();
        versionsMock.mockResolvedValue([v1]);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        const drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        await drawer.findByText('v1 · latest');
        await waitFor(() =>
          expect(drawer.getByRole('button', { name: 'Start run' })).toHaveFocus(),
        );
      });

      it('Trigger now says why a never-saved pipeline cannot run, and starts nothing', async () => {
        seedRan();
        versionsMock.mockResolvedValue([]);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        const drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        expect(await drawer.findByText(/Save a version first/)).toBeInTheDocument();
        expect(drawer.getByRole('button', { name: 'Start run' })).toBeDisabled();
        expect(runMock).not.toHaveBeenCalled();
      });

      it('asks before dropping a typed param value, but not an untouched default', async () => {
        seedRan();
        versionsMock.mockResolvedValue([v2]);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        let drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        await drawer.findByLabelText('region');
        // Seeded with the defaults, it holds nothing typed: Cancel just closes.
        await user.click(drawer.getByRole('button', { name: 'Cancel' }));
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: /Trigger now/ })).not.toBeInTheDocument(),
        );
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        drawer = within(await screen.findByRole('dialog', { name: /Trigger now/ }));
        await user.type(await drawer.findByLabelText('region'), '-west');
        await user.click(drawer.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
      });

      it('closes the Trigger now drawer when its pipeline leaves the list', async () => {
        seedRan();
        versionsMock.mockResolvedValue([v2]);
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('1 active / 1');
        await chooseRowAction(user, 'Nightly', 'Trigger now…');
        await screen.findByRole('dialog', { name: /Trigger now/ });
        listMock.mockResolvedValue([]);
        await chooseRowAction(user, 'Nightly', 'Archive');
        await answerConfirm(user, 'accept');
        await waitFor(() =>
          expect(screen.queryByRole('dialog', { name: /Trigger now/ })).not.toBeInTheDocument(),
        );
      });

      /** #1569 OR37 slice 8 — Duplicate… and Clone from version…, one drawer. */
      describe('duplicate', () => {
        const heads = (latestVersion: number | null) =>
          statesMock.mockResolvedValue([{ pipelineId: 'pl_1', latestVersion, active: null }]);
        const copy = pipeline({ id: 'pl_copy', name: 'Nightly (copy)' });
        const open = async (user: ReturnType<typeof userEvent.setup>, item: string) => {
          await screen.findByText('1 active / 1');
          await chooseRowAction(user, 'Nightly', item);
          return within(await screen.findByRole('dialog', { name: new RegExp(item.slice(0, -1)) }));
        };
        beforeEach(() => {
          seedRan();
          heads(2);
          versionsMock.mockResolvedValue([v1, v2]);
          duplicateMock.mockResolvedValue(copy);
        });

        it('Duplicate… copies the latest version under "<name> (copy)", then closes and refreshes', async () => {
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          const version = drawer.getByRole('combobox', { name: 'Version' });
          expect(await drawer.findByRole('option', { name: 'Latest (v2)' })).toBeInTheDocument();
          expect(version).toHaveValue('latest');
          expect(drawer.getByRole('textbox', { name: /Name/ })).toHaveValue('Nightly (copy)');
          const lists = listMock.mock.calls.length;
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          await waitFor(() =>
            expect(screen.queryByRole('dialog', { name: /Duplicate/ })).not.toBeInTheDocument(),
          );
          // Latest: no version handed over, so the copy is read as it is made.
          expect(duplicateMock).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'pl_1' }),
            'Nightly (copy)',
            undefined,
          );
          expect(listMock.mock.calls.length).toBeGreaterThan(lists);
        });

        it('a picked version is copied as that version, and renames an untouched name only', async () => {
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await drawer.findByRole('option', { name: 'v1' });
          // The head is offered once, as Latest, not again as v2.
          expect(drawer.queryByRole('option', { name: 'v2' })).not.toBeInTheDocument();
          const version = drawer.getByRole('combobox', { name: 'Version' });
          const name = drawer.getByRole('textbox', { name: /Name/ });
          await user.selectOptions(version, 'v1');
          expect(name).toHaveValue('Nightly v1 (copy)');
          await user.clear(name);
          await user.type(name, 'Restored');
          await user.selectOptions(version, 'Latest (v2)');
          await user.selectOptions(version, 'v1');
          expect(name).toHaveValue('Restored');
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          await waitFor(() => expect(duplicateMock).toHaveBeenCalledTimes(1));
          expect(duplicateMock.mock.calls[0]![1]).toBe('Restored');
          expect(duplicateMock.mock.calls[0]![2]).toBe(1);
        });

        it('Clone from version… starts on the version below the head, focused', async () => {
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Clone from version…');
          const version = drawer.getByRole('combobox', { name: 'Version' });
          expect(version).toHaveValue('1');
          expect(version).toHaveFocus();
          expect(drawer.getByRole('textbox', { name: /Name/ })).toHaveValue('Nightly v1 (copy)');
          await drawer.findByRole('option', { name: 'Latest (v2)' });
          await user.click(drawer.getByRole('button', { name: 'Clone' }));
          await waitFor(() => expect(duplicateMock).toHaveBeenCalledTimes(1));
          expect(duplicateMock.mock.calls[0]![2]).toBe(1);
        });

        it('offers Clone from version… only once there is a version to go back to', async () => {
          heads(1);
          const user = userEvent.setup();
          renderPage();
          await screen.findByText('1 active / 1');
          // The row's version count has ANSWERED, so it is the count that disables.
          await waitFor(() => expect(statesMock).toHaveBeenCalled());
          await act(() => Promise.resolve());
          const item = await chooseRowAction(user, 'Nightly', 'Clone from version…');
          expect(item).toHaveAttribute('aria-disabled', 'true');
          expect(screen.queryByRole('dialog', { name: /Clone/ })).not.toBeInTheDocument();
        });

        it('when the versions cannot be read, Latest still copies and a picked version is refused', async () => {
          versionsMock.mockRejectedValue(new Error('boom'));
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Clone from version…');
          expect(await drawer.findByRole('alert')).toHaveTextContent(
            'Could not read the versions: boom',
          );
          // The failure does not take focus from where the operator is.
          expect(drawer.getByRole('combobox', { name: 'Version' })).toHaveFocus();
          await user.click(drawer.getByRole('button', { name: 'Clone' }));
          expect(await drawer.findByRole('alert')).toHaveTextContent(
            'v1 could not be read. Retry, or pick Latest.',
          );
          expect(duplicateMock).not.toHaveBeenCalled();
          await user.selectOptions(drawer.getByRole('combobox', { name: 'Version' }), 'Latest');
          // Picking again clears the refusal: only the failed read is left.
          expect(drawer.getByRole('alert')).toHaveTextContent('Could not read the versions: boom');
          await user.click(drawer.getByRole('button', { name: 'Clone' }));
          await waitFor(() => expect(duplicateMock).toHaveBeenCalledTimes(1));
          expect(duplicateMock.mock.calls[0]![2]).toBeUndefined();
        });

        it('says a never-saved source copies as an empty pipeline', async () => {
          heads(null);
          versionsMock.mockResolvedValue([]);
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await drawer.findByRole('option', { name: 'None saved' });
          expect(drawer.getByRole('combobox', { name: 'Version' })).toBeDisabled();
        });

        it('Retry reads the versions again, and keeps focus in the form', async () => {
          versionsMock.mockRejectedValueOnce(new Error('boom'));
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await user.click(await drawer.findByRole('button', { name: 'Retry' }));
          expect(drawer.getByRole('combobox', { name: 'Version' })).toHaveFocus();
          await drawer.findByRole('option', { name: 'v1' });
          expect(drawer.queryByRole('alert')).not.toBeInTheDocument();
          await user.selectOptions(drawer.getByRole('combobox', { name: 'Version' }), 'v1');
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          await waitFor(() => expect(duplicateMock).toHaveBeenCalledTimes(1));
          expect(duplicateMock.mock.calls[0]![2]).toBe(1);
        });

        it('waits for the list before copying a chosen version', async () => {
          let answer!: (v: PipelineVersionHistoryItem[]) => void;
          versionsMock.mockReturnValue(new Promise((r) => (answer = r)));
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Clone from version…');
          expect(drawer.getByRole('button', { name: 'Clone' })).toBeDisabled();
          await act(async () => answer([v1, v2]));
          expect(drawer.getByRole('button', { name: 'Clone' })).toBeEnabled();
        });

        it('a preset that is now the head reads as Latest, not as a version', async () => {
          // The grid's count says 2; the drawer's read finds v1 is the head.
          versionsMock.mockResolvedValue([v1]);
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Clone from version…');
          await drawer.findByRole('option', { name: 'Latest (v1)' });
          expect(drawer.getByRole('combobox', { name: 'Version' })).toHaveValue('latest');
          expect(drawer.getByRole('textbox', { name: /Name/ })).toHaveValue('Nightly (copy)');
        });

        it('copies the row as it is now, not as it was when the drawer opened', async () => {
          const user = userEvent.setup();
          const store = createPipelinesStore();
          renderWithDataRouter(<PipelinesPage store={store} />, '/author/pipelines');
          const drawer = await open(user, 'Duplicate…');
          await drawer.findByRole('option', { name: 'v1' });
          listMock.mockResolvedValue([pipeline({ name: 'Nightly', folder: 'Moved' })]);
          await act(() => store.getState().refresh());
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          await waitFor(() => expect(duplicateMock).toHaveBeenCalledTimes(1));
          expect(duplicateMock.mock.calls[0]![0]).toMatchObject({ folder: 'Moved' });
        });

        it('refuses a blank name beside the field, without a request', async () => {
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await user.clear(drawer.getByRole('textbox', { name: /Name/ }));
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          expect(await drawer.findAllByText('Enter a name.')).not.toHaveLength(0);
          expect(duplicateMock).not.toHaveBeenCalled();
        });

        it('keeps the drawer and says why when the copy is refused', async () => {
          duplicateMock.mockRejectedValue(new Error('disk full'));
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          expect(await drawer.findByText(/disk full/)).toBeInTheDocument();
          expect(drawer.getByRole('textbox', { name: /Name/ })).toHaveValue('Nightly (copy)');
        });

        it('a copy in flight when its pipeline leaves the list finishes in its drawer first', async () => {
          let finish!: (p: Pipeline) => void;
          duplicateMock.mockReturnValue(new Promise((r) => (finish = r)));
          const user = userEvent.setup();
          renderPage();
          const drawer = await open(user, 'Duplicate…');
          await user.click(drawer.getByRole('button', { name: 'Duplicate' }));
          expect(drawer.getByRole('button', { name: 'Creating…' })).toBeDisabled();
          listMock.mockResolvedValue([]);
          await chooseRowAction(user, 'Nightly', 'Archive');
          await answerConfirm(user, 'accept');
          await waitFor(() => expect(archiveMock).toHaveBeenCalled());
          await waitFor(() => expect(screen.queryByText('1 active / 1')).not.toBeInTheDocument());
          // Still there, still saying it is creating.
          expect(screen.getByRole('button', { name: 'Creating…' })).toBeInTheDocument();
          listMock.mockResolvedValue([copy]);
          await act(async () => finish(copy));
          await waitFor(() =>
            expect(screen.queryByRole('dialog', { name: /Duplicate/ })).not.toBeInTheDocument(),
          );
        });

        it('closes when its pipeline leaves the list', async () => {
          const user = userEvent.setup();
          renderPage();
          await open(user, 'Duplicate…');
          listMock.mockResolvedValue([]);
          await chooseRowAction(user, 'Nightly', 'Archive');
          await answerConfirm(user, 'accept');
          await waitFor(() =>
            expect(screen.queryByRole('dialog', { name: /Duplicate/ })).not.toBeInTheDocument(),
          );
        });
      });
    });
  });

  /** #1476 OR28 slice 8 — each row's state badge. */
  describe('state column', () => {
    const repo = {
      id: 'wg_1',
      ownerId: null,
      repoUrl: 'file:///tmp/repo.git',
      collabBranch: 'main',
      workingBranch: 'feature/x',
      observedCollabHead: null,
      importedFromCommit: null,
      lastFetchAt: 1,
      lastFetchError: null,
      createdAt: 1,
      updatedAt: 1,
      state: 'ready' as const,
      hasStoredToken: false,
    };
    const badge = (name: string) => screen.findByRole('group', { name: `${name} state` });

    it('says Saved, with no version number and no live part, in a DB-only workspace', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
      statesMock.mockResolvedValue([{ pipelineId: 'pl_1', latestVersion: 2, active: null }]);
      renderPage();
      const group = await badge('Nightly');
      // #1569 — no version number on the list; it is the hover detail's.
      expect(group).toHaveTextContent(/^Saved\./);
      expect(group).not.toHaveTextContent(/v2 \(latest\)/);
      expect(group.querySelector('[data-part="live"]')).toBeNull();
      expect(syncMock).not.toHaveBeenCalled();
    });

    it('says which rows differ from live, and which are uncommitted, with a repo', async () => {
      listMock.mockResolvedValue([
        pipeline({ name: 'Behind' }),
        pipeline({ id: 'pl_2', resourceId: 'res_pl2', name: 'Current' }),
      ]);
      statesMock.mockResolvedValue([
        { pipelineId: 'pl_1', latestVersion: 3, active: { versionId: 'pv_1', version: 1 } },
        { pipelineId: 'pl_2', latestVersion: 1, active: { versionId: 'pv_2', version: 1 } },
      ]);
      gitMock.mockResolvedValue(repo);
      syncMock.mockResolvedValue({
        fetchedAt: 2,
        fetched: false,
        workingBranch: 'feature/x',
        base: null,
        baseBranch: null,
        hasUncommittedChanges: true,
        pipelines: [{ pipelineId: 'pl_1', change: 'modified' }],
        divergence: { state: 'unknown', importBase: null, collabHead: null },
      });
      renderPage();
      const behind = await badge('Behind');
      await waitFor(() =>
        expect(behind.querySelector('[data-part="git"]')).toHaveTextContent(/^uncommitted\./),
      );
      expect(behind.querySelector('[data-part="live"]')).toHaveAttribute('data-tone', 'warning');
      expect(behind.querySelector('[data-part="live"]')).toHaveTextContent(/^Live \(behind\)\./);
      const current = await badge('Current');
      expect(current.querySelector('[data-part="live"]')).toHaveTextContent(
        /^Live ✓ \(the latest version\)/,
      );
      expect(current.querySelector('[data-part="git"]')).toBeNull();
    });

    it('a failed read leaves the row without a badge, and the list intact', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
      statesMock.mockRejectedValue(new ApiError(500, 'boom'));
      renderPage();
      expect(await screen.findByText('Nightly')).toBeInTheDocument();
      await waitFor(() => expect(statesMock).toHaveBeenCalled());
      expect(screen.queryByRole('group', { name: 'Nightly state' })).toBeNull();
    });

    it('a failed re-read takes back what it can no longer back', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
      statesMock.mockResolvedValue([{ pipelineId: 'pl_1', latestVersion: 2, active: null }]);
      gitMock.mockResolvedValue(repo);
      syncMock.mockResolvedValue({
        fetchedAt: 2,
        fetched: false,
        workingBranch: 'feature/x',
        base: null,
        baseBranch: null,
        hasUncommittedChanges: true,
        pipelines: [{ pipelineId: 'pl_1', change: 'added' }],
        divergence: { state: 'unknown', importBase: null, collabHead: null },
      });
      renderPage();
      const group = await badge('Nightly');
      await waitFor(() => expect(group.querySelector('[data-part="git"]')).not.toBeNull());
      syncMock.mockRejectedValue(new ApiError(500, 'boom'));
      window.dispatchEvent(new Event('focus'));
      await waitFor(() => expect(group.querySelector('[data-part="git"]')).toBeNull());
      expect(group.querySelector('[data-part="live"]')).toHaveTextContent(/^Not published/);
      gitMock.mockRejectedValue(new ApiError(500, 'boom'));
      window.dispatchEvent(new Event('focus'));
      await waitFor(() => expect(group.querySelector('[data-part="live"]')).toBeNull());
      statesMock.mockRejectedValue(new ApiError(500, 'boom'));
      window.dispatchEvent(new Event('focus'));
      await waitFor(() =>
        expect(screen.queryByRole('group', { name: 'Nightly state' })).toBeNull(),
      );
    });

    it('re-reads on focus, where a save in another tab shows up', async () => {
      listMock.mockResolvedValue([pipeline({ name: 'Nightly' })]);
      statesMock.mockResolvedValue([{ pipelineId: 'pl_1', latestVersion: null, active: null }]);
      renderPage();
      expect(await badge('Nightly')).toHaveTextContent(/^Not saved/);
      statesMock.mockResolvedValue([{ pipelineId: 'pl_1', latestVersion: 1, active: null }]);
      const summaryReads = summariesMock.mock.calls.length;
      window.dispatchEvent(new Event('focus'));
      await waitFor(async () => expect(await badge('Nightly')).toHaveTextContent(/^Saved/));
      // The grid's row facts are re-read with the row states (#1569).
      expect(summariesMock.mock.calls.length).toBeGreaterThan(summaryReads);
    });
  });

  /** #1569 slice 3 — the toolbar's New pipeline opens the drawer form. */
  async function openNewDrawer(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '+ New pipeline' }));
    return within(screen.getByRole('form', { name: 'New pipeline' }));
  }

  it('has no create card on the page: New pipeline is a toolbar button that opens a drawer', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('No pipelines yet.');
    expect(screen.queryByRole('form', { name: 'New pipeline' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Export file')).not.toBeInTheDocument();
    const form = await openNewDrawer(user);
    expect(form.getByLabelText(/^Name/)).toHaveFocus();
  });

  it('creates a pipeline with the entered name, closes the drawer and refreshes', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText(/No pipelines yet/i);
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText(/^Name/), '  Fresh ');
    await user.click(form.getByRole('button', { name: 'Create pipeline' }));

    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith({ name: 'Fresh', folder: null }, ''),
    );
    // Refresh after create: listPipelines called again (mount + post-create).
    // That refresh is also what keeps the Factory resources pane — mounted
    // beside this page over the same store — from showing a stale tree.
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'New pipeline' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: '+ New pipeline' })).toHaveFocus();
  });

  it("files a new pipeline under an existing folder's own spelling", async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Nightly', folder: 'Ops' })]);
    renderPage();
    await screen.findByText('Nightly');
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText(/^Name/), 'Hourly');
    await user.type(form.getByLabelText('Folder'), ' ops ');
    await user.click(form.getByRole('button', { name: 'Create pipeline' }));
    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith({ name: 'Hourly', folder: 'Ops' }, ''),
    );
  });

  it('#1569 — sends the description as typed, and asks before dropping it', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText(/No pipelines yet/i);
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText('Description'), ' Loads the extract');
    // Typed into, the drawer is dirty: Cancel asks rather than discarding.
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /keep editing/i }));
    await user.type(form.getByLabelText(/^Name/), 'Fresh');
    await user.click(form.getByRole('button', { name: 'Create pipeline' }));
    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith(
        { name: 'Fresh', folder: null },
        ' Loads the extract',
      ),
    );
  });

  it('refuses a blank name and a bad folder beside their fields, without a request', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText(/No pipelines yet/i);
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText(/^Name/), '   ');
    await user.type(form.getByLabelText('Folder'), 'a/b');
    await user.click(form.getByRole('button', { name: 'Create pipeline' }));
    expect(await form.findByText('Enter a name.')).toBeInTheDocument();
    expect(form.getByText("A folder name cannot contain '/' (folders do not nest)")).toBeVisible();
    expect(form.getByLabelText(/^Name/)).toHaveAttribute('aria-invalid', 'true');
    expect(createMock).not.toHaveBeenCalled();
  });

  it('lets the sort and filters change under a drawer with typed input, without asking', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Nightly', folder: 'Ops' })]);
    const { router } = renderPage();
    await screen.findByText('Nightly');
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText(/^Name/), 'Half typed');
    await user.selectOptions(screen.getByLabelText('Filter by folder'), 'Ops');
    await waitFor(() => expect(router.state.location.search).toContain('folder=Ops'));
    expect(form.queryByText(/unsaved changes/i)).not.toBeInTheDocument();
    expect(form.getByLabelText(/^Name/)).toHaveValue('Half typed');
  });

  it('shows the live list after creating from the Archived view', async () => {
    const user = userEvent.setup();
    const { router } = renderWithDataRouter(
      <PipelinesPage store={createPipelinesStore()} />,
      '/author/pipelines?archived=1',
    );
    await screen.findByText('No archived pipelines.');
    const form = await openNewDrawer(user);
    await user.type(form.getByLabelText(/^Name/), 'Fresh');
    await user.click(form.getByRole('button', { name: 'Create pipeline' }));
    await waitFor(() => expect(createMock).toHaveBeenCalled());
    await waitFor(() => expect(router.state.location.search).not.toContain('archived'));
  });

  /**
   * #1058 — archive is the only way to retire a pipeline that has ever run, and
   * the archived view is the only way back. Both halves, plus the load-status
   * honesty the view needs to be a real recovery surface.
   */
  describe('#1058 archive and the way back', () => {
    it('archives after confirmation, naming the consequences in the confirm', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
      renderPage();

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      // The confirm is where every consequence is named — the route discards
      // the trigger ids it disabled, so nothing can be reported afterwards.
      const asked = await answerConfirm(user, 'accept');

      await waitFor(() => expect(archiveMock).toHaveBeenCalledWith('pl_1'));
      expect(asked).toContain('Nightly digest');
      expect(asked).toMatch(/run history are KEPT/i);
      expect(asked).toContain('triggers stay disabled');
      expect(asked).toMatch(/Commit will delete its file/);
      // The live list refreshes: the row has left it, and the Factory resources
      // pane shares that store.
      await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    });

    it('does not archive when the confirmation is declined', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
      renderPage();

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'cancel');
      expect(archiveMock).not.toHaveBeenCalled();
    });

    // Escape answers Cancel (#1397): dismissing the dialog is never a yes.
    it('does not archive when the dialog is dismissed with Escape', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
      renderPage();

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await screen.findByRole('alertdialog');
      pressInConfirm('Escape');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

      expect(archiveMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole('button', { name: 'Actions for Nightly digest' }),
      ).toBeInTheDocument();
    });

    it('fetches the archived set only when the view is opened', async () => {
      const user = userEvent.setup();
      listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
      renderPage();

      // Closed: no request at all. A recovery surface nobody opened must not
      // cost a round-trip on every visit to the page.
      await screen.findByText(/No pipelines yet/i);
      expect(listArchivedMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Archived' }));
      expect(await screen.findByText('Retired')).toBeInTheDocument();
      expect(listArchivedMock).toHaveBeenCalledTimes(1);
    });

    it('unarchives from the archived list and refreshes BOTH lists', async () => {
      const user = userEvent.setup();
      listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
      renderPage();
      await screen.findByText(/No pipelines yet/i);
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      await chooseRowAction(user, 'Retired', 'Unarchive');

      await waitFor(() => expect(restoreMock).toHaveBeenCalledWith('pl_9'));
      // The row leaves the archived list and rejoins the live one, so both are
      // re-read — a stale live list would hide the pipeline just recovered.
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    });

    it('reports a failed archived load AS a failure, never as an empty list', async () => {
      const user = userEvent.setup();
      listArchivedMock.mockRejectedValue(new Error('server down'));
      renderPage();
      await screen.findByText(/No pipelines yet/i);

      await user.click(screen.getByRole('button', { name: 'Archived' }));

      // The lie this guards against: "No archived pipelines" over a load that
      // never answered tells the operator their pipeline is gone, on the ONE
      // surface that exists to bring it back.
      expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load archived/i);
      expect(screen.queryByText(/No archived pipelines/i)).not.toBeInTheDocument();

      // And the failure is not a dead end.
      listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
      await user.click(screen.getByRole('button', { name: /Retry loading archived/i }));
      expect(await screen.findByText('Retired')).toBeInTheDocument();
    });

    it('drops a SUPERSEDED archived load, so a stale answer cannot overwrite a fresh one', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);

      // Two loads whose completion order is controlled here, because that is
      // the whole defect: they apply in COMPLETION order, not issue order.
      const first = deferred<Pipeline[]>();
      const second = deferred<Pipeline[]>();
      listArchivedMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      renderPage();

      // 1. Open — load #1 starts, carrying a view from BEFORE the archive below.
      await user.click(await screen.findByRole('button', { name: 'Archived' }));
      // 2. Close before it answers, 3. archive (invalidating the cache),
      //    4. reopen — load #2 starts and is the only correct answer.
      await user.click(screen.getByRole('button', { name: 'Archived' }));
      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'accept');
      await waitFor(() => expect(archiveMock).toHaveBeenCalled());
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      // 5. The fresher load lands first and is right.
      second.resolve([pipeline({ id: 'pl_9', name: 'Retired' })]);
      expect(await screen.findByText('Retired')).toBeInTheDocument();

      // 6. The STALE load finally answers, with a list from before the archive.
      first.resolve([]);

      // It must be dropped. Without the guard the view overwrites itself
      // with "No archived pipelines" — the exact lie the status triple exists
      // to prevent, on the ONE surface that is the way back out of archive, and
      // nothing refetches to self-correct.
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(2));
      expect(screen.queryByText(/No archived pipelines/i)).not.toBeInTheDocument();
      expect(screen.getByText('Retired')).toBeInTheDocument();
    });

    it('supersedes an in-flight load when an archive invalidates the CLOSED view', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);

      // The load is still in flight when the view is closed, and nothing
      // reopens it before it answers — so unlike the case above, no SECOND
      // load exists to move the counter past it.
      const inFlight = deferred<Pipeline[]>();
      listArchivedMock.mockReturnValueOnce(inFlight.promise);
      renderPage();

      await user.click(await screen.findByRole('button', { name: 'Archived' }));
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(1));
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'accept');
      await waitFor(() => expect(archiveMock).toHaveBeenCalled());

      // Only NOW does the pre-archive load answer. Invalidation has to have
      // superseded it: if it is allowed to land it writes `ready` over the
      // `idle` the archive just set, and reopening then sees a non-idle status
      // and never refetches — permanently hiding the pipeline just archived
      // from the ONE surface that is the way back to it.
      inFlight.resolve([]);
      listArchivedMock.mockResolvedValue([pipeline({ name: 'Nightly digest', archived: true })]);

      await user.click(screen.getByRole('button', { name: 'Archived' }));
      // In the archived view, a row's menu is the archived row's.
      expect(
        await screen.findByRole('button', { name: 'Actions for Nightly digest' }),
      ).toBeInTheDocument();
      expect(listArchivedMock).toHaveBeenCalledTimes(2);
    });

    it('loads the archived set when a REOPEN races an in-flight archive', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);

      const firstLoad = deferred<Pipeline[]>();
      listArchivedMock.mockReturnValueOnce(firstLoad.promise);
      const archiving = deferred<Pipeline>();
      archiveMock.mockReturnValueOnce(archiving.promise);
      renderPage();

      // Open (load A starts), close, then archive — which reads `showArchived`
      // as false at CLICK time and holds that value across its awaits.
      await user.click(await screen.findByRole('button', { name: 'Archived' }));
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(1));
      await user.click(screen.getByRole('button', { name: 'Archived' }));
      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'accept');

      // Reopen while the archive is still in flight. Load A is still 'loading',
      // so an open that only fetches on the CLICK cannot fetch here.
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      listArchivedMock.mockResolvedValue([pipeline({ name: 'Nightly digest', archived: true })]);
      archiving.resolve(pipeline({ archived: true }));
      firstLoad.resolve([]);

      // The archive lands last and invalidates the set. The view is OPEN by
      // then, so it has to load: otherwise it sits at `idle` while open, which
      // renders no rows, no error and no "Loading…" — a blank view that
      // nothing refetches, hiding the pipeline just archived.
      // In the archived view, a row's menu is the archived row's.
      expect(
        await screen.findByRole('button', { name: 'Actions for Nightly digest' }),
      ).toBeInTheDocument();
    });

    it('re-reads the archived set after an archive performed while it was closed', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
      renderPage();

      // Open, then close — so a naive "fetch once" would now be holding a list
      // that predates the archive below.
      await user.click(await screen.findByRole('button', { name: 'Archived' }));
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(1));
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'accept');
      await waitFor(() => expect(archiveMock).toHaveBeenCalled());
      // Still closed, so still no second request.
      expect(listArchivedMock).toHaveBeenCalledTimes(1);

      listArchivedMock.mockResolvedValue([pipeline({ name: 'Nightly digest', archived: true })]);
      await user.click(screen.getByRole('button', { name: 'Archived' }));
      // The row just archived is THERE, because opening refetched.
      // In the archived view, a row's menu is the archived row's.
      expect(
        await screen.findByRole('button', { name: 'Actions for Nightly digest' }),
      ).toBeInTheDocument();
    });

    /**
     * A SUCCESSFUL archive must never be reported as a failed one. The handler
     * wraps its follow-up reads in the same try/catch as the mutation, so the
     * only thing keeping "Could not archive" honest is that neither follow-up
     * can reject: `pipelinesStore.refresh` says so in its contract, and
     * `loadArchived` reports its own failure into the view's status.
     *
     * Both are non-local to the handler, which is exactly why they are pinned
     * here — the day either starts rejecting, the operator is told their
     * archive failed when the row is already gone, and the recovery surface is
     * the one place that lie is expensive.
     */
    it('reports a follow-up READ failure as itself, not as a failed archive', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([pipeline({ name: 'Nightly digest' })]);
      const archiving = deferred<Pipeline>();
      archiveMock.mockReturnValueOnce(archiving.promise);
      renderPage();

      await chooseRowAction(user, 'Nightly digest', 'Archive');
      await answerConfirm(user, 'accept');
      await waitFor(() => expect(archiveMock).toHaveBeenCalledWith('pl_1'));

      // The archived view OPEN by the time the archive lands (it replaces the
      // live list, so it cannot be open when the archive starts), so the
      // archive's follow-up takes the `loadArchived` branch.
      await user.click(screen.getByRole('button', { name: 'Archived' }));
      await waitFor(() => expect(listArchivedMock).toHaveBeenCalledTimes(1));

      // Both follow-up reads fail: the live refresh AND the archived reload.
      listMock.mockRejectedValue(new Error('live list down'));
      listArchivedMock.mockRejectedValue(new Error('archived list down'));
      archiving.resolve(pipeline({ archived: true }));

      expect(await screen.findByText(/Could not load archived pipelines/i)).toBeInTheDocument();
      expect(screen.getByText(/live list down/i)).toBeInTheDocument();
      // The archive itself SUCCEEDED, so nothing may say otherwise.
      expect(screen.queryByText(/Could not archive/i)).not.toBeInTheDocument();
    });

    it('reports a follow-up READ failure as itself, not as a failed unarchive', async () => {
      const user = userEvent.setup();
      listArchivedMock.mockResolvedValue([pipeline({ id: 'pl_9', name: 'Retired' })]);
      renderPage();
      await screen.findByText(/No pipelines yet/i);
      await user.click(screen.getByRole('button', { name: 'Archived' }));

      listMock.mockRejectedValue(new Error('live list down'));
      listArchivedMock.mockRejectedValue(new Error('archived list down'));

      await chooseRowAction(user, 'Retired', 'Unarchive');

      await waitFor(() => expect(restoreMock).toHaveBeenCalledWith('pl_9'));
      expect(await screen.findByText(/Could not load archived pipelines/i)).toBeInTheDocument();
      expect(screen.queryByText(/Could not unarchive/i)).not.toBeInTheDocument();
    });
  });

  it('deletes a pipeline after confirmation', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Doomed' })]);
    renderPage();
    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('pl_1'));
  });

  // #1470 — the row and its ⋯ unmount with the delete; focus goes to the next
  // row's ⋯ rather than to <body>, and to the New pipeline name when none is left.
  it("hands focus to the next row's ⋯ after a confirmed delete", async () => {
    const user = userEvent.setup();
    const kept = pipeline({ id: 'pl_2', name: 'Kept' });
    listMock.mockResolvedValue([pipeline({ name: 'Doomed' }), kept]);
    renderPage();
    await screen.findByText('Kept');
    listMock.mockResolvedValue([kept]);
    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(screen.queryByText('Doomed')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Kept' })).toHaveFocus(),
    );
  });

  it('hands focus to the New pipeline button after archiving the last pipeline', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Only' })]);
    renderPage();
    await screen.findByText('Only');
    listMock.mockResolvedValue([]);
    await chooseRowAction(user, 'Only', 'Archive');
    await answerConfirm(user, 'accept');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '+ New pipeline' })).toHaveFocus(),
    );
  });

  // #1470 — the row's ⋯ still works while its delete is in flight; Delete
  // again must not ask a second time (accepting that would 404 into the banner).
  it("asks once while the row's delete is in flight", async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Doomed' })]);
    let release: () => void = () => {};
    deleteMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderPage();
    await screen.findByText('Doomed');
    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(1));
    await chooseRowAction(user, 'Doomed', 'Delete');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    release();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it('shows a friendly message when deleting a pipeline that has runs (409)', async () => {
    const user = userEvent.setup();
    deleteMock.mockRejectedValue(new ApiError(409, 'pipeline has runs'));
    listMock.mockResolvedValue([pipeline({ name: 'Busy' })]);
    renderPage();
    await chooseRowAction(user, 'Busy', 'Delete');
    await answerConfirm(user, 'accept');
    expect(await screen.findByText(/it has run history/i)).toBeInTheDocument();
  });

  it('#1397 — names the triggers the delete takes with it, and asks for the name first', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Doomed' })]);
    dependentsMock.mockResolvedValue({
      ...NO_DEPENDENTS,
      triggers: [{ id: 't1', name: 'At 2am' }],
    });
    renderPage();
    await chooseRowAction(user, 'Doomed', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('also deletes 1 trigger bound to it (At 2am)');
    // Typing the name is what arms Delete.
    const del = within(dialog).getByRole('button', { name: 'Delete' });
    expect(del).toBeDisabled();
    setConfirmName('Doomed', 'Doomed');
    expect(del).toBeEnabled();
    await user.click(del);
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('pl_1'));
  });

  it('#1397 — run history refuses up front: no question, no delete, and focus back on ⋯', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Busy' })]);
    dependentsMock.mockResolvedValue({ ...NO_DEPENDENTS, hasRuns: true });
    renderPage();
    await chooseRowAction(user, 'Busy', 'Delete');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Cannot delete “Busy”: it has run history. Archive it instead',
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(document.activeElement).toHaveAccessibleName('Actions for Busy');
  });

  it('does not delete when confirmation is declined', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([pipeline({ name: 'Safe' })]);
    renderPage();
    await chooseRowAction(user, 'Safe', 'Delete');
    await answerConfirm(user, 'cancel');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  /**
   * U4 moved the open pipeline into the URL. Open used to be a BUTTON that
   * swapped this page for the canvas in local state, which meant the canvas had
   * no address to link to, bookmark, or come Back from.
   */
  it('opens a pipeline through a LINK to its own route, encoding the id', async () => {
    listMock.mockResolvedValue([pipeline({ id: 'pl/1', name: 'Editable' })]);
    renderPage();
    const open = await screen.findByRole('link', { name: /Open Editable/i });
    expect(open).toHaveAttribute('href', '/author/pipelines/pl%2F1');
  });

  it('exports a pipeline to a file named after it AND its id', async () => {
    const user = userEvent.setup();
    exportMock.mockResolvedValue('{"canonical":"bytes"}');
    listMock.mockResolvedValue([pipeline({ id: 'pl_7', name: 'Nightly digest' })]);
    renderPage();

    await chooseRowAction(user, 'Nightly digest', 'Export');

    await waitFor(() => expect(exportMock).toHaveBeenCalledWith('pl_7'));
    // The bytes go to disk untouched — an export is a canonical artifact.
    expect(downloadMock).toHaveBeenCalledWith(
      'pipeline-nightly-digest-pl_7.json',
      '{"canonical":"bytes"}',
    );
  });

  /**
   * #960 — the AFFORDANCE half. The correctness half (two clicks in one tick,
   * before React re-renders) is proved in `hooks/useBusyAction.test.ts`, and
   * deliberately NOT here: `user.click` does not dispatch on a natively
   * disabled button, so a click-twice test through this page would stay green
   * with the ref guard deleted and would certify nothing.
   */
  it('disables the Export item for THAT row while its export is in flight', async () => {
    const user = userEvent.setup();
    const gate = deferred<string>();
    exportMock.mockReturnValue(gate.promise);
    listMock.mockResolvedValue([
      pipeline({ id: 'pl_7', name: 'Nightly digest' }),
      pipeline({ id: 'pl_8', name: 'Other' }),
    ]);
    renderPage();

    const openExport = async (row: string) => {
      await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
      return screen.findByRole('menuitem', { name: 'Export' });
    };

    const idle = await openExport('Nightly digest');
    expect(idle).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(idle);
    await waitFor(() => expect(exportMock).toHaveBeenCalledWith('pl_7'));
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    // Reopen the row's menu: its Export is busy while the request is in flight.
    expect(await openExport('Nightly digest')).toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);

    // Keyed by row, not page-wide: a second pipeline stays exportable, which is
    // why this is a Set rather than one busy flag.
    expect(await openExport('Other')).not.toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);

    gate.resolve('{"canonical":"bytes"}');
    expect(await openExport('Nightly digest')).not.toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);
  });

  it('reports a failed export instead of saving the error body to disk', async () => {
    const user = userEvent.setup();
    exportMock.mockRejectedValue(new ApiError(404, 'pipeline "pl_1" not found'));
    listMock.mockResolvedValue([pipeline({ name: 'Gone' })]);
    renderPage();

    await chooseRowAction(user, 'Gone', 'Export');

    expect(await screen.findByText(/Could not export “Gone”.*not found/)).toBeInTheDocument();
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('offers the import surface and the demo in the Import drawer', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('No pipelines yet.');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    const drawer = within(screen.getByRole('form', { name: 'Import' }));
    expect(drawer.getByLabelText('Export file')).toHaveFocus();
    expect(await drawer.findByRole('button', { name: 'Load demo' })).toBeInTheDocument();
    await user.click(drawer.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('form', { name: 'Import' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import' })).toHaveFocus();
  });

  it('#1399 OR8 — Home’s quick actions: ?do=new opens New pipeline, ?do=import opens Import, once', async () => {
    const user = userEvent.setup();
    const { router } = renderWithDataRouter(
      <PipelinesPage store={createPipelinesStore()} />,
      `/author/pipelines?${QUICK_ACTION_PARAM}=new`,
    );
    expect(await screen.findByRole('form', { name: 'New pipeline' })).toBeInTheDocument();
    // Pressed through the toolbar button, and the param dropped so a reload does not reopen it.
    expect(router.state.location.search).toBe('');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: '+ New pipeline' })).toHaveFocus();
  });

  it('#1399 OR8 — ?do=import opens the Import drawer', async () => {
    renderWithDataRouter(
      <PipelinesPage store={createPipelinesStore()} />,
      `/author/pipelines?${QUICK_ACTION_PARAM}=import`,
    );
    const drawer = within(await screen.findByRole('form', { name: 'Import' }));
    expect(drawer.getByLabelText('Export file')).toBeInTheDocument();
  });

  it('holds the Import drawer open while the demo loads, then refreshes the list', async () => {
    const user = userEvent.setup();
    const load = deferred<void>();
    vi.mocked(demoApi.loadDemo).mockReturnValue(load.promise as never);
    renderPage();
    await screen.findByText('No pipelines yet.');
    await user.click(screen.getByRole('button', { name: 'Import' }));
    const drawer = within(screen.getByRole('form', { name: 'Import' }));
    await user.click(await drawer.findByRole('button', { name: 'Load demo' }));
    expect(drawer.getByRole('button', { name: 'Close' })).toBeDisabled();
    // Escape on the drawer itself, not on the now-disabled Load demo button.
    const dialog = screen.getByRole('dialog', { name: 'Import' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('form', { name: 'Import' })).toBeInTheDocument();
    // …and the toolbar cannot swap the drawer out from under the load.
    const newButton = screen.getByRole('button', { name: '+ New pipeline' });
    expect(newButton).toHaveAttribute('aria-disabled', 'true');
    await user.click(newButton);
    expect(screen.queryByRole('form', { name: 'New pipeline' })).not.toBeInTheDocument();
    load.resolve();
    await waitFor(() => expect(drawer.getByRole('button', { name: 'Close' })).toBeEnabled());
    expect(listMock).toHaveBeenCalledTimes(2);
    // The page hears of it from the drawer's effect, a commit after Close.
    await waitFor(() => expect(newButton).toHaveAttribute('aria-disabled', 'false'));
    // Idle, the same Escape closes it.
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Import' }), { key: 'Escape' });
    expect(screen.queryByRole('form', { name: 'Import' })).not.toBeInTheDocument();
  });

  it('surfaces a load error', async () => {
    listMock.mockRejectedValue(new Error('boom'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(/boom/i);
  });

  it('does not claim "no pipelines yet" when the load FAILED', async () => {
    listMock.mockRejectedValue(new Error('boom'));
    renderPage();
    await screen.findByRole('alert');
    expect(screen.queryByText(/No pipelines yet/i)).not.toBeInTheDocument();
  });

  /**
   * #761 — re-entering the page retries a load that failed.
   *
   * This page DOES unmount on navigation, unlike the Author pane, so it looks
   * like it should recover for free. It did not: `ensureFresh` skips a failed
   * load by design, which defeated the fresh mount on its own and left the
   * banner up on every return until Retry or a browser reload.
   *
   * Both renders share ONE store deliberately — `renderPage`'s fresh-store-per-
   * case isolation is what a re-entry must NOT have, since the whole defect
   * lives in the state carried across the unmount.
   */
  it('retries a FAILED load when the page is re-entered', async () => {
    const store = createPipelinesStore();
    listMock.mockRejectedValueOnce(new Error('boom'));

    const first = renderWithRouter(<PipelinesPage store={store} />, '/author/pipelines');
    expect(await screen.findByRole('alert')).toHaveTextContent(/boom/i);
    first.unmount();

    listMock.mockResolvedValueOnce([pipeline()]);
    renderWithRouter(<PipelinesPage store={store} />, '/author/pipelines');

    expect(await screen.findByText('My pipeline')).toBeInTheDocument();
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
