import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { PipelineVersionSchema } from '@autonomy-studio/shared';
import { AppShell } from './AppShell';
import { Status } from './announcer';
import { PipelineCanvas } from '../pages/pipeline/PipelineCanvas';
import * as pipelinesApi from '../api/pipelines';
import * as versionApi from '../api/version';

vi.mock('../api/connections', async (importActual) => ({
  ...(await importActual<typeof import('../api/connections')>()),
  listConnections: vi.fn().mockResolvedValue([]),
}));
vi.mock('../api/datasets', async (importActual) => ({
  ...(await importActual<typeof import('../api/datasets')>()),
  listDatasets: vi.fn().mockResolvedValue([]),
}));
vi.mock('../api/globalParams', async (importActual) => ({
  ...(await importActual<typeof import('../api/globalParams')>()),
  listGlobalParams: vi.fn().mockResolvedValue([]),
}));
vi.mock('../api/workspaceSettings', () => ({
  getWorkspaceSettings: vi.fn().mockResolvedValue({
    settings: { defaultActivityTimeoutSeconds: 43_200, lookupMaxRows: 1000 },
    stored: false,
  }),
  putWorkspaceSettings: vi.fn(),
}));
vi.mock('../api/workspaceGit', async (importActual) => ({
  ...(await importActual<typeof import('../api/workspaceGit')>()),
  getWorkspaceGit: vi.fn().mockResolvedValue(null),
}));
vi.mock('../api/triggers', async (importActual) => ({
  ...(await importActual<typeof import('../api/triggers')>()),
  listTriggers: vi.fn().mockResolvedValue([]),
}));
vi.mock('../api/pipelines', async (importActual) => ({
  ...(await importActual<typeof import('../api/pipelines')>()),
  listPipelineVersions: vi.fn(),
  getPipelineVersion: vi.fn(),
  getActivePipelineVersion: vi.fn().mockResolvedValue(null),
  createPipelineVersion: vi.fn(),
  validatePipelineDraft: vi.fn(),
}));

vi.mock('../api/version', async (importActual) => ({
  ...(await importActual<typeof import('../api/version')>()),
  getUpdateStatus: vi.fn(),
  getUpdateProgress: vi.fn(),
  getVersion: vi.fn(),
}));

const build = (version: string) => ({
  version,
  commit: 'x',
  builtAt: '2026-07-30T00:00:00.000Z',
  arch: 'arm64',
});

afterEach(() => vi.clearAllMocks());

const version = PipelineVersionSchema.parse({
  id: 'plv_1',
  resourceId: 'res_plv1',
  pipelineId: 'pl_1',
  version: 1,
  params: [],
  outputs: [],
  nodes: [],
  edges: [],
  containers: [],
  catalogVersion: 1,
  createdAt: 1,
});

/** #1249 — the shell's one live region, with the busiest page inside it. */
describe('the shell announcer (#1249)', () => {
  it('is the ONLY role=status with the shell, an update banner and PipelineCanvas mounted', async () => {
    vi.mocked(versionApi.getVersion).mockResolvedValue(build('2026.07.29'));
    vi.mocked(versionApi.getUpdateProgress).mockResolvedValue({
      managed: false,
      phase: 'idle',
      request: null,
      result: null,
      rollbackAvailable: false,
    });
    vi.mocked(versionApi.getUpdateStatus).mockResolvedValue({
      current: build('2026.07.29'),
      latest: build('2026.07.30'),
      updateAvailable: true,
      notes: null,
    });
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
        nodeCount: 0,
        edgeCount: 0,
        containerCount: 0,
        outputCount: 0,
      },
    ]);
    vi.mocked(pipelinesApi.getPipelineVersion).mockResolvedValue(version);
    const router = createMemoryRouter(
      [
        {
          element: <AppShell />,
          children: [
            {
              path: '/author/pipelines/:pipelineId',
              element: (
                <PipelineCanvas
                  pipelineId="pl_1"
                  pipelineName="P"
                  archived={false}
                  onUnarchived={() => {}}
                  onArchived={() => {}}
                />
              ),
            },
          ],
        },
      ],
      { initialEntries: ['/author/pipelines/pl_1'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(document.querySelector('.update-banner')).not.toBeNull());
    // The banner stays visible text but is announced through the one region.
    await waitFor(() => expect(screen.getByTestId('announcer')).toHaveTextContent('2026.07.30'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    const regions = screen.getAllByRole('status');
    expect(regions).toHaveLength(1);
    expect(regions[0]).toBe(screen.getByTestId('announcer'));
  });

  it('a Status outside a shell is its own status; inside it has no role', async () => {
    render(<Status>alone</Status>);
    expect(screen.getByRole('status')).toHaveTextContent('alone');
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

describe('one announcer, by construction (#1249)', () => {
  it('no source file declares its own role="status"; only the announcer does', () => {
    const src = join(__dirname, '..');
    const offenders = sourceFiles(src)
      .filter((f) => !f.endsWith(join('shell', 'announcer.tsx')))
      .filter((f) => /<[A-Za-z][^<>]*\brole="status"/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
