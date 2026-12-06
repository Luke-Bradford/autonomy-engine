import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PipelineVersionSchema, WAIT_ACTIVITY_TYPE } from '@autonomy-studio/shared';
import { PipelineCanvas } from './PipelineCanvas';
import * as pipelinesApi from '../../api/pipelines';
import { blockingIssues, CHECK_SETTLE_MS, locatedIssues, SETTLED_CHECK_FROM } from './canvasIssues';

vi.mock('../../api/connections', async (importActual) => ({
  ...(await importActual<typeof import('../../api/connections')>()),
  listConnections: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../api/datasets', async (importActual) => ({
  ...(await importActual<typeof import('../../api/datasets')>()),
  listDatasets: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../api/globalParams', async (importActual) => ({
  ...(await importActual<typeof import('../../api/globalParams')>()),
  listGlobalParams: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../api/workspaceSettings', () => ({
  getWorkspaceSettings: vi.fn().mockResolvedValue({
    settings: { defaultActivityTimeoutSeconds: 43_200, lookupMaxRows: 1000 },
    stored: false,
  }),
  putWorkspaceSettings: vi.fn(),
}));
vi.mock('../../api/workspaceGit', async (importActual) => ({
  ...(await importActual<typeof import('../../api/workspaceGit')>()),
  getWorkspaceGit: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../api/triggers', async (importActual) => ({
  ...(await importActual<typeof import('../../api/triggers')>()),
  listTriggers: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../api/pipelines', async (importActual) => ({
  ...(await importActual<typeof import('../../api/pipelines')>()),
  listPipelineVersions: vi.fn(),
  getPipelineVersion: vi.fn(),
  getActivePipelineVersion: vi.fn().mockResolvedValue(null),
  createPipelineVersion: vi.fn(),
  validatePipelineDraft: vi.fn(),
}));

/**
 * A version of `SETTLED_CHECK_FROM` Wait activities and one param, named
 * `param`. The first activity reads `params.p`, so the doc is valid only while
 * the param is named `p`.
 */
function bigVersion(param = 'p') {
  return PipelineVersionSchema.parse({
    id: 'plv_1',
    resourceId: 'res_plv1',
    pipelineId: 'pl_1',
    version: 1,
    params: [{ name: param, type: 'string', required: false }],
    outputs: [],
    nodes: Array.from({ length: SETTLED_CHECK_FROM }, (_, i) => ({
      id: `n_${String(i)}`,
      type: WAIT_ACTIVITY_TYPE,
      config: { seconds: i === 0 ? '${params.p}' : '${1}' },
      position: { x: 0, y: i * 160 },
    })),
    edges: [],
    containers: [],
    catalogVersion: 1,
    createdAt: 1,
  });
}

function mount(param?: string) {
  const version = bigVersion(param);
  vi.mocked(pipelinesApi.listPipelineVersions).mockResolvedValue([
    {
      id: version.id,
      pipelineId: version.pipelineId,
      version: version.version,
      params: version.params,
      createdAt: version.createdAt,
      resourceId: version.resourceId,
      authorId: null,
      changeNote: null,
      nodeCount: version.nodes.length,
      edgeCount: 0,
      containerCount: 0,
      outputCount: 0,
    },
  ]);
  vi.mocked(pipelinesApi.getPipelineVersion).mockResolvedValue(version);
  // A data router: an edited canvas holds navigation with `useBlocker`.
  const router = createMemoryRouter(
    [
      {
        path: '/author/pipelines/:pipelineId',
        element: (
          <PipelineCanvas
            pipelineId="pl_1"
            pipelineName="Big"
            archived={false}
            onUnarchived={() => {}}
            onArchived={() => {}}
          />
        ),
      },
    ],
    { initialEntries: ['/author/pipelines/pl_1'] },
  );
  return render(<RouterProvider router={router} />);
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Let the mount's loads land and its own check settle (on the real clock, which
 * armed that timer), then take over the clock the next settle waits on.
 */
async function loaded() {
  await screen.findByLabelText('Parameter 1 name');
  await act(() => new Promise((resolve) => setTimeout(resolve, CHECK_SETTLE_MS + 50)));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

/** Run every pending promise callback, as a resolved request would. */
async function flush() {
  await act(async () => {});
}

describe('PipelineCanvas on a big doc (#1411 OR20)', () => {
  it('refuses a Save pressed before the deferred check catches up with the edit', async () => {
    mount();
    await loaded();
    const save = screen.getByRole('button', { name: 'Save version' });
    expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Parameter 1 name'), { target: { value: '' } });
    // The check has not settled, so the button is still gated on the valid doc.
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await flush();
    expect(pipelinesApi.createPipelineVersion).not.toHaveBeenCalled();
    expect(
      screen.getByText('Fix the 2 validation issue(s) in the Problems panel to save.'),
    ).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(CHECK_SETTLE_MS);
    });
    expect(save).toBeDisabled();
  });

  it('keeps Debug closed when it is pressed before the deferred check catches up with the edit', async () => {
    mount();
    await loaded();
    const debug = screen.getByRole('button', { name: 'Debug' });
    fireEvent.change(screen.getByLabelText('Parameter 1 name'), { target: { value: '' } });
    // The check has not settled, so the button is still gated on the valid doc.
    expect(debug).toBeEnabled();
    fireEvent.click(debug);
    expect(debug).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.getByText('Fix the 2 validation issue(s) in the Problems panel to debug.'),
    ).toBeInTheDocument();
  });

  it('lists a server issue the edit also raised once, when Validate runs before the check settles', async () => {
    mount();
    await loaded();
    const before = bigVersion();
    expect(blockingIssues({ ...before, description: '', annotations: [], globals: [] })).toEqual(
      [],
    );
    // Renaming the param leaves `${params.p}` reading a param that is gone.
    const edited = { ...before, params: [{ ...before.params[0]!, name: 'q' }], globals: [] };
    const raised = locatedIssues(edited);
    expect(raised).toHaveLength(1);
    const issue = raised[0]!;
    vi.mocked(pipelinesApi.validatePipelineDraft).mockResolvedValue({
      issues: [issue],
      totalIssues: 1,
    });
    fireEvent.change(screen.getByLabelText('Parameter 1 name'), { target: { value: 'q' } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await flush();
    act(() => {
      vi.advanceTimersByTime(CHECK_SETTLE_MS);
    });
    await flush();
    expect(screen.getByText('Validation: 1 problem — see Problems.')).toBeInTheDocument();
    // The server's answer and the caught-up client check are the same issue.
    const problems = within(screen.getByRole('region', { name: 'Problems' }));
    expect(problems.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      "node 'Wait 1' config.seconds: ${params.p} is not a declared param",
    ]);
  });

  it("announces the live doc's count when Validate runs before the check settles", async () => {
    mount('q');
    await loaded();
    expect(screen.getByRole('button', { name: 'Save version' })).toBeDisabled();
    vi.mocked(pipelinesApi.validatePipelineDraft).mockResolvedValue({ issues: [], totalIssues: 0 });
    // The rename fixes the only issue; the badges have not caught up yet.
    fireEvent.change(screen.getByLabelText('Parameter 1 name'), { target: { value: 'p' } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await flush();
    expect(screen.getByText('Validation: no problems found.')).toBeInTheDocument();
  });
});
