import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { AccountQuotaDisplayState, HomeSummary, RunSummary } from '@autonomy-studio/shared';
import { HomePage, HOME_RECENT_RUNS } from './HomePage';
import { GET_STARTED_STEPS, HOME_QUICK_ACTIONS } from './homeContent';
import { listRuns } from '../api/runs';
import { fetchHomeSummary } from '../api/home';
import { fetchAccountQuotaDisplay } from '../api/monitor';
import { QUICK_ACTION_PARAM } from '../lib/quickAction';
import { pipelinePath } from './author/pipelinePath';
import { GUIDE_PAGES } from './help/guidePages';
import { runStatusLabel } from './runs/runStatus';
import { runDetailPath } from './runs/runPath';

vi.mock('../api/demo', async () => (await import('../testing/apiModuleMocks')).demoModuleMock());

vi.mock('../api/runs', async (importActual) => ({
  ...(await importActual<typeof import('../api/runs')>()),
  listRuns: vi.fn(),
}));

vi.mock('../api/home', () => ({ fetchHomeSummary: vi.fn() }));
vi.mock('../api/monitor', async (importActual) => ({
  ...(await importActual<typeof import('../api/monitor')>()),
  fetchAccountQuotaDisplay: vi.fn(),
}));

const listRunsMock = vi.mocked(listRuns);
const homeMock = vi.mocked(fetchHomeSummary);
const quotaMock = vi.mocked(fetchAccountQuotaDisplay);

const NOW = 1_700_000_000_000;

/** An empty workspace's summary, as the server answers it. */
function summary(over: Partial<HomeSummary> = {}): HomeSummary {
  return {
    generatedAt: NOW,
    runs: { since: '24h', windowStart: NOW - 86_400_000, total: 0, byStatus: [] },
    attention: { total: 0, items: [] },
    nextFires: [],
    recentPipelines: [],
    setup: { connection: false, pipeline: false, run: false, trigger: false },
    ...over,
  };
}

const UNREADABLE_QUOTA: AccountQuotaDisplayState = {
  generated_at: NOW / 1000,
  account: { claude: null },
  unavailable: { claude: 'no_credential' },
};

beforeEach(() => {
  homeMock.mockResolvedValue(summary());
  quotaMock.mockResolvedValue(UNREADABLE_QUOTA);
});

afterEach(() => {
  vi.clearAllMocks();
});

function runRow(over: Partial<RunSummary> = {}): RunSummary {
  return {
    id: 'run_1',
    ownerId: 'local',
    pipelineVersionId: 'pv_1',
    triggerId: null,
    parentRunId: null,
    params: {},
    status: 'success',
    leaseUntil: null,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_060_000,
    pipelineId: 'pl_1',
    pipelineName: 'Nightly report',
    pipelineVersion: 3,
    debug: false,
    annotations: [],
    triggerName: null,
    cost: { kind: 'none' },
    ...over,
  } as RunSummary;
}

/** Home is rendered inside a router because every run row is a `Link`. */
function renderHome() {
  const router = createMemoryRouter(
    [
      { path: '/', element: <HomePage /> },
      { path: '*', element: <p>elsewhere</p> },
    ],
    { initialEntries: ['/'] },
  );
  return { ...render(<RouterProvider router={router} />), router };
}

describe('HomePage', () => {
  it('renders the newest runs with pipeline name, version and status', async () => {
    listRunsMock.mockResolvedValue({
      items: [
        runRow({ id: 'run_new', pipelineName: 'Nightly report', pipelineVersion: 3 }),
        runRow({ id: 'run_old', pipelineName: 'Digest', pipelineVersion: 1, status: 'queued' }),
      ],
      nextCursor: null,
    });
    renderHome();

    expect(await screen.findByRole('link', { name: 'Nightly report v3' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Digest v1' })).toBeInTheDocument();
    // `queued` deliberately, and it is the only status that makes this
    // assertion mean anything: its LABEL is "queued (slot)" while its enum
    // value is "queued", so rendering `r.status` raw fails here. Asserted with
    // `success`/`failure` — where label and value coincide — the test passes
    // with the shared vocabulary bypassed entirely, which is how it was first
    // written and what the mutation pass caught.
    expect(screen.getByText(runStatusLabel('queued'))).toBeInTheDocument();
    expect(screen.queryByText('queued')).not.toBeInTheDocument();

    // Server order is the rendered order — Home imposes none of its own.
    const links = screen.getAllByRole('link');
    const runLinks = links.filter((a) => a.getAttribute('href')?.includes('/runs/'));
    expect(runLinks[0]).toHaveAttribute('href', expect.stringContaining('run_new'));
  });

  it('links each row to that run’s detail route', async () => {
    listRunsMock.mockResolvedValue({ items: [runRow({ id: 'run_abc' })], nextCursor: null });
    renderHome();

    const link = await screen.findByRole('link', { name: /Nightly report v3/ });
    // Through the shared builder, not a literal path — `runDetailPath` is the
    // one place a run-detail URL is constructed, and it encodes the id.
    expect(link.getAttribute('href')).toContain(runDetailPath('run_abc'));
  });

  it('#1594 OR40 S6 — lays the runs out as the one table style, each status in its own row', async () => {
    listRunsMock.mockResolvedValue({
      items: [
        runRow({ id: 'run_a', pipelineName: 'Nightly report', pipelineVersion: 3 }),
        runRow({ id: 'run_b', pipelineName: 'Digest', pipelineVersion: 1, status: 'queued' }),
      ],
      nextCursor: null,
    });
    renderHome();

    const table = await screen.findByRole('table', { name: 'Recent runs' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['Pipeline', 'Status', 'Started']);
    const [, first, second] = within(table).getAllByRole('row');
    expect(within(first!).getByRole('link')).toHaveTextContent('Nightly report v3');
    expect(within(second!).getByRole('link')).toHaveTextContent('Digest v1');
    expect(second).toHaveTextContent(runStatusLabel('queued'));
    // A cut name is whole in its tooltip.
    expect(within(second!).getByTitle('Digest v1')).toBeInTheDocument();
  });

  it('#1594 OR40 S6 — puts no prose under the title, and no cards', async () => {
    listRunsMock.mockResolvedValue({ items: [runRow({ id: 'run_a' })], nextCursor: null });
    const { container } = renderHome();
    await screen.findByRole('table', { name: 'Recent runs' });

    expect(container.querySelector('.page-hint')).toBeNull();
    // Each shortcut is a list item holding one link — nothing card-shaped
    // (the e2e reads the computed border and surface).
    const items = within(screen.getByRole('region', { name: 'Go to' })).getAllByRole('listitem');
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(within(item).getAllByRole('link')).toHaveLength(1);
  });

  it('says the workspace has no runs only when the first page really returned none', async () => {
    listRunsMock.mockResolvedValue({ items: [], nextCursor: null });
    renderHome();

    // #1395 — names the editor's Run, not only the Triggers page.
    expect(await screen.findByText(/Press Run in a pipeline's editor/)).toBeInTheDocument();
  });

  it('renders NEITHER rows nor the empty state while the first page is still loading', async () => {
    // The guard against manufacturing an absent fact: a pending load is not the
    // same claim as "this workspace has no runs", and defaulting the list to
    // `[]` would render the second while the first is true.
    listRunsMock.mockReturnValue(new Promise(() => {}));
    renderHome();

    expect(screen.getByText('Loading runs…')).toBeInTheDocument();
    // #1398 OR7 — a table skeleton holds the rows' place.
    expect(screen.getByRole('status', { name: 'Loading runs…' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(screen.queryByText(/No runs yet/)).not.toBeInTheDocument();
    // The runs table itself must be absent: no rows while the page is pending.
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('surfaces a failed load instead of showing an empty workspace', async () => {
    listRunsMock.mockRejectedValue(new Error('boom'));
    renderHome();

    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.queryByText(/No runs yet/)).not.toBeInTheDocument();
  });

  it('fetches exactly ONE page, asking for its own size and no cursor', async () => {
    listRunsMock.mockResolvedValue({
      items: [runRow(), runRow({ id: 'run_2', pipelineName: 'Digest', pipelineVersion: 1 })],
      // A server that says there ARE older runs. Home must still not walk:
      // it renders a prefix and offers no way to extend it.
      nextCursor: 'cur_1',
    });
    renderHome();
    await screen.findByRole('link', { name: 'Nightly report v3' });

    expect(listRunsMock).toHaveBeenCalledTimes(1);
    // The ARGUMENTS matter, not just the count — a reader that fetched page two
    // once would satisfy a bare call-count assertion.
    const [filters, cursor, , pageSize] = listRunsMock.mock.calls[0]!;
    expect(filters).toEqual({});
    expect(cursor).toBeUndefined();
    expect(pageSize).toBe(HOME_RECENT_RUNS);
    expect(screen.queryByRole('button', { name: /older|more/i })).not.toBeInTheDocument();
  });

  it('still signposts the other hubs', async () => {
    listRunsMock.mockResolvedValue({ items: [], nextCursor: null });
    renderHome();

    for (const label of ['Author', 'Monitor', 'Manage']) {
      expect(await screen.findByRole('link', { name: label })).toBeInTheDocument();
    }
    // One `h1`, so `getByRole('heading', {name: 'Home'})` stays unambiguous.
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  describe('#1399 OR8 — tiles, lists, quick actions and the checklist', () => {
    const region = (name: string) => screen.findByRole('region', { name });

    beforeEach(() => {
      listRunsMock.mockResolvedValue({ items: [], nextCursor: null });
    });

    it('the runs tile: the server’s 24h counts by status, each opening the Runs list on them', async () => {
      homeMock.mockResolvedValue(
        summary({
          runs: {
            since: '24h',
            windowStart: NOW - 86_400_000,
            total: 5,
            byStatus: [
              { status: 'queued', count: 1 },
              { status: 'success', count: 3 },
              { status: 'failure', count: 1 },
            ],
          },
        }),
      );
      renderHome();
      const tile = within(await region('Runs, last 24h'));
      expect(await tile.findByRole('link', { name: '5 runs' })).toHaveAttribute(
        'href',
        '/monitor/runs?since=24h',
      );
      const queued = tile.getByRole('link', { name: `1 ${runStatusLabel('queued')}` });
      expect(queued).toHaveAttribute('href', '/monitor/runs?since=24h&status=queued');
      expect(tile.getByRole('link', { name: `3 ${runStatusLabel('success')}` })).toHaveAttribute(
        'href',
        '/monitor/runs?since=24h&status=success',
      );
    });

    it('the attention tile: the failing count and each pipeline linking to its failing run', async () => {
      homeMock.mockResolvedValue(
        summary({
          attention: {
            total: 7,
            items: [
              {
                pipelineId: 'pl_1',
                pipelineName: 'Nightly report',
                runId: 'run_bad',
                status: 'failure',
                startedAt: NOW - 1000,
              },
            ],
          },
        }),
      );
      renderHome();
      const tile = within(await region('Needs attention'));
      // The SERVER's total, not the length of the capped list.
      expect(await tile.findByText('7 pipelines failing')).toBeInTheDocument();
      expect(tile.getByRole('link', { name: 'Nightly report' })).toHaveAttribute(
        'href',
        runDetailPath('run_bad'),
      );
    });

    it('the next-scheduled tile: each fire with its trigger and pipeline', async () => {
      homeMock.mockResolvedValue(
        summary({
          nextFires: [
            {
              triggerId: 'trg_1',
              triggerName: 'Hourly',
              at: NOW + 60_000,
              pipelineId: 'pl_1',
              pipelineName: 'Nightly report',
            },
          ],
        }),
      );
      renderHome();
      const tile = within(await region('Next scheduled'));
      expect(await tile.findByRole('link', { name: 'Hourly → Nightly report' })).toHaveAttribute(
        'href',
        pipelinePath('pl_1'),
      );
    });

    it('the quota tile: each window’s used share', async () => {
      quotaMock.mockResolvedValue({
        generated_at: NOW / 1000,
        account: {
          claude: {
            five_hour: { utilization: 0.42, resets_at: null },
            seven_day: { utilization: 0.07, resets_at: null },
          },
        },
      });
      renderHome();
      const tile = within(await region('Quota'));
      expect(await tile.findByText('Claude: 5-hour 42% used · 7-day 7% used')).toBeInTheDocument();
      // Read once, never polled.
      expect(quotaMock).toHaveBeenCalledTimes(1);
    });

    it('an unreadable quota says Unavailable and why, never 0%', async () => {
      renderHome();
      const tile = within(await region('Quota'));
      expect(await tile.findByText(/Claude: Unavailable\./)).toBeInTheDocument();
      expect(tile.queryByText(/0%/)).not.toBeInTheDocument();
    });

    it('a retained older quota reading is shown only labelled as last read', async () => {
      quotaMock.mockResolvedValue({
        ...UNREADABLE_QUOTA,
        last_known: {
          claude: { seven_day: { utilization: 0.13, resets_at: null } },
          read_at: NOW / 1000 - 600,
        },
      });
      renderHome();
      const tile = within(await region('Quota'));
      expect(
        await tile.findByText(/^Claude: Unavailable\. .* Last read .*: 7-day 13% used\.$/),
      ).toBeInTheDocument();
    });

    it('lists the recently edited pipelines, each opening its editor', async () => {
      homeMock.mockResolvedValue(
        summary({
          recentPipelines: [
            { id: 'pl_a', name: 'Alpha', modifiedAt: NOW },
            { id: 'pl_b', name: 'Beta', modifiedAt: NOW - 1000 },
          ],
        }),
      );
      renderHome();
      const table = await screen.findByRole('table', { name: 'Recently edited pipelines' });
      const [, first, second] = within(table).getAllByRole('row');
      expect(within(first!).getByRole('link', { name: 'Alpha' })).toHaveAttribute(
        'href',
        pipelinePath('pl_a'),
      );
      expect(within(second!).getByRole('link', { name: 'Beta' })).toBeInTheDocument();
    });

    it('offers the three quick actions, each opening its page’s own toolbar action', async () => {
      const user = userEvent.setup();
      expect(HOME_QUICK_ACTIONS.map((a) => a.label)).toEqual([
        'New pipeline',
        'New connection',
        'Import',
      ]);
      const expected = {
        'New pipeline': `/author/pipelines?${QUICK_ACTION_PARAM}=new`,
        'New connection': `/manage/connections?${QUICK_ACTION_PARAM}=new`,
        Import: `/author/pipelines?${QUICK_ACTION_PARAM}=import`,
      };
      for (const [label, to] of Object.entries(expected)) {
        const { router } = renderHome();
        await user.click(await screen.findByRole('button', { name: label }));
        const { pathname, search } = router.state.location;
        expect(`${pathname}${search}`).toBe(to);
        cleanup();
      }
    });

    it('the checklist: each step done from the server’s flags, each linking to its guide section', async () => {
      homeMock.mockResolvedValue(
        summary({ setup: { connection: true, pipeline: true, run: false, trigger: false } }),
      );
      renderHome();
      const list = within(await region('Get started'));
      const items = list.getAllByRole('listitem');
      expect(items.map((li) => li.textContent)).toEqual([
        '✓ Done Create a connection',
        '✓ Done Build a pipeline',
        'To do Run it',
        'To do Schedule it',
      ]);
      expect(GET_STARTED_STEPS).toHaveLength(4);
      expect(list.getByRole('link', { name: 'Create a connection' })).toHaveAttribute(
        'href',
        '/help/getting-started#2-add-a-connection',
      );
      expect(list.getByRole('link', { name: 'Build a pipeline' })).toHaveAttribute(
        'href',
        '/help/getting-started#3-build-a-pipeline',
      );
      expect(list.getByRole('link', { name: 'Run it' })).toHaveAttribute(
        'href',
        '/help/getting-started#4-run-it',
      );
      expect(list.getByRole('link', { name: 'Schedule it' })).toHaveAttribute(
        'href',
        '/help/getting-started#5-schedule-it',
      );
    });

    it('every checklist heading is a real heading of the getting-started guide', async () => {
      const page = await GUIDE_PAGES['getting-started.md']!();
      for (const step of GET_STARTED_STEPS) expect(page).toContain(`\n## ${step.heading}\n`);
    });

    it('hides the checklist once every step is done', async () => {
      homeMock.mockResolvedValue(
        summary({ setup: { connection: true, pipeline: true, run: true, trigger: true } }),
      );
      renderHome();
      await region('Runs, last 24h');
      await waitFor(() => expect(homeMock).toHaveBeenCalled());
      await screen.findByText('No runs in the last 24 hours.');
      expect(screen.queryByRole('region', { name: 'Get started' })).not.toBeInTheDocument();
    });

    it('an empty workspace reads cleanly: plain sentences, no zeros or NaN', async () => {
      const { container } = renderHome();
      expect(await screen.findByText('No runs in the last 24 hours.')).toBeInTheDocument();
      expect(screen.getByText(/Nothing failing/)).toBeInTheDocument();
      expect(screen.getByText('No schedules armed.')).toBeInTheDocument();
      expect(screen.getByText(/No pipelines yet\./)).toBeInTheDocument();
      expect(await screen.findByText(/Press Run in a pipeline's editor/)).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Get started' })).toBeInTheDocument();
      await screen.findByText(/Claude: Unavailable/);
      expect(container.textContent).not.toMatch(/NaN|undefined|\b0 runs\b|0%/);
    });

    it('a failed summary read is said, not shown as an empty workspace', async () => {
      homeMock.mockRejectedValue(new Error('summary down'));
      renderHome();
      expect(await screen.findByText('summary down')).toBeInTheDocument();
      expect(screen.queryByText('No runs in the last 24 hours.')).not.toBeInTheDocument();
      expect(screen.queryByText('No schedules armed.')).not.toBeInTheDocument();
    });
  });
});
