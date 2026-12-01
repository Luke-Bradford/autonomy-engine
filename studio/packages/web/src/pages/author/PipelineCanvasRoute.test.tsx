import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { Pipeline } from '@autonomy-studio/shared';
import { PipelineCanvasRoute } from './PipelineCanvasRoute';
import { ApiError } from '../../api/client';
import { renderWithRouter } from '../../testing/renderWithRouter';
import * as pipelinesApi from '../../api/pipelines';
import * as connectionsApi from '../../api/connections';
import { createPipelinesStore, type PipelinesStore } from '../../stores/pipelinesStore';

vi.mock('../../api/pipelines', async (importActual) => ({
  ...(await importActual<typeof import('../../api/pipelines')>()),
  getPipeline: vi.fn(),
  listPipelineVersions: vi.fn(() => new Promise(() => {})),
}));

vi.mock('../../api/connections', async (importActual) => ({
  ...(await importActual<typeof import('../../api/connections')>()),
  listConnections: vi.fn(() => new Promise(() => {})),
}));

// The canvas is React-Flow-heavy and has its own coverage; this file is about
// the ROUTE's three states (loading / resolved / unresolvable).
vi.mock('../pipeline/PipelineCanvas', () => ({
  PipelineCanvas: ({
    pipelineId,
    pipelineName,
    archived,
    onUnarchived,
    onArchived,
  }: {
    pipelineId: string;
    pipelineName: string;
    archived: boolean;
    onUnarchived: () => void;
    onArchived: (pipeline: Pipeline) => void;
  }) => (
    <div>
      <span>{`canvas:${pipelineId}:${pipelineName}`}</span>
      {/* #907 — the archived flag as the canvas actually receives it. The
          banner itself is the real canvas's (and its e2e's); what this file
          owns is that the ROUTE hands the fact down and updates its own copy
          when the canvas reports the pipeline unarchived. */}
      <span>{`archived:${String(archived)}`}</span>
      <button type="button" onClick={onUnarchived}>
        Report unarchived
      </button>
      {/* #1397 — the canvas reports the ROW its archive returned, and the
          stub reports one with a name the fetch never saw, so the route is
          proved to adopt the row rather than flip a flag on its stale copy. */}
      <button
        type="button"
        onClick={() =>
          onArchived({ ...ARCHIVED_ROW_BASE, id: pipelineId, name: 'Renamed since open' })
        }
      >
        Report archived
      </button>
    </div>
  ),
}));

const getMock = vi.mocked(pipelinesApi.getPipeline);
const versionsMock = vi.mocked(pipelinesApi.listPipelineVersions);
const connectionsMock = vi.mocked(connectionsApi.listConnections);

/** An archived row, as `archivePipeline` returns one. */
const ARCHIVED_ROW_BASE: Pipeline = {
  id: 'pl_1',
  resourceId: 'res_pl1',
  ownerId: 'local',
  name: 'Nightly digest',
  concurrency: null,
  folder: null,
  archived: true,
  createdAt: 1,
  updatedAt: 2,
};

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

/**
 * Mount the route under a real `:pipelineId` pattern, as `ROUTES` does. Over a
 * stub list store by default: an archive or unarchive refreshes it (#1397), and
 * the shared singleton would reach the real `fetch`.
 */
function renderRoute(
  path: string,
  store: PipelinesStore = createPipelinesStore(() => Promise.resolve([])),
) {
  return renderWithRouter(
    <>
      <Routes>
        <Route path="/author/pipelines" element={<span>list</span>} />
        <Route
          path="/author/pipelines/:pipelineId"
          element={<PipelineCanvasRoute store={store} />}
        />
      </Routes>
      <LocationProbe />
    </>,
    path,
  );
}

beforeEach(() => {
  getMock.mockResolvedValue({
    id: 'pl_1',
    resourceId: 'res_pl1',
    ownerId: 'local',
    name: 'Nightly digest',
    concurrency: null,
    folder: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PipelineCanvasRoute', () => {
  it('starts the canvas reads in parallel with getPipeline, and still gates the heading on the name (#720)', async () => {
    let resolvePipeline: (p: Pipeline) => void = () => {};
    getMock.mockReturnValue(new Promise<Pipeline>((r) => (resolvePipeline = r)));
    renderRoute('/author/pipelines/pl_1');
    // getPipeline is still pending, yet versions + connections are already in flight.
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(versionsMock).toHaveBeenCalledWith('pl_1');
    expect(connectionsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/^canvas:/)).not.toBeInTheDocument();
    await act(async () => {
      resolvePipeline({ ...ARCHIVED_ROW_BASE, archived: false });
    });
    expect(await screen.findByText('canvas:pl_1:Nightly digest')).toBeInTheDocument();
  });

  it('resolves the pipeline by id and hands its NAME to the canvas', async () => {
    renderRoute('/author/pipelines/pl_1');
    expect(await screen.findByText('canvas:pl_1:Nightly digest')).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith('pl_1', expect.anything());
  });

  /**
   * #907 — the canvas warns on an archived pipeline, and the warning has to
   * clear once the operator acts on it. The fetch answers ONCE at mount, so a
   * route that did not update its own copy would leave the banner standing
   * over a pipeline that is no longer archived — telling the operator their
   * saves are refused when they are not.
   */
  describe('#907 — the archived fact reaches the canvas, and clears when acted on', () => {
    const archivedPipeline = {
      id: 'pl_1',
      resourceId: 'res_pl1',
      ownerId: 'local',
      name: 'Nightly digest',
      concurrency: null,
      folder: null,
      archived: true,
      createdAt: 1,
      updatedAt: 1,
    };

    it('hands the archived flag down as fetched', async () => {
      getMock.mockResolvedValue(archivedPipeline);
      renderRoute('/author/pipelines/pl_1');
      expect(await screen.findByText('archived:true')).toBeInTheDocument();
    });

    it('stops saying archived once the canvas reports it unarchived', async () => {
      getMock.mockResolvedValue(archivedPipeline);
      renderRoute('/author/pipelines/pl_1');
      expect(await screen.findByText('archived:true')).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Report unarchived' }));

      expect(await screen.findByText('archived:false')).toBeInTheDocument();
      // Settled from the route's OWN state — no second fetch is issued, and
      // none would help: the canvas already knows the outcome it just caused.
      expect(getMock).toHaveBeenCalledTimes(1);
    });

    it('is not archived for an ordinary pipeline', async () => {
      renderRoute('/author/pipelines/pl_1');
      expect(await screen.findByText('archived:false')).toBeInTheDocument();
    });
  });

  it('shows a loading hint rather than a placeholder name', async () => {
    getMock.mockReturnValue(new Promise(() => undefined));
    renderRoute('/author/pipelines/pl_1');
    // A heading that later swaps to the real name reads as a flicker of the
    // WRONG pipeline, which is worse than a moment of "Loading".
    expect(await screen.findByText(/Loading pipeline/i)).toBeInTheDocument();
    // #1398 OR7 — said by a canvas skeleton, not a line of text on a blank page.
    expect(screen.getByRole('status', { name: 'Loading pipeline…' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('calls a 404 what it is, rather than reporting a fault', async () => {
    getMock.mockRejectedValue(new ApiError(404, 'no such pipeline'));
    renderRoute('/author/pipelines/gone');

    expect(await screen.findByRole('heading', { name: 'Pipeline not found' })).toBeInTheDocument();
    const back = screen.getByRole('link', { name: /Back to pipelines/i });
    expect(back).toHaveAttribute('href', '/author/pipelines');
    /* #1242 — deliberately BARE, and pinned so the decision is not re-litigated
       by whoever next reads the ticket's "three back controls" table. This one
       sits in a `<p>` of error prose, not a `page-header`, so `.page-back`'s
       chip would be wrong here: it is a link in a sentence. What fixed it was
       the global `a` rule, which needs no class — and adding one would silently
       turn this into the fourth treatment the ticket exists to remove. */
    expect(back).not.toHaveAttribute('class');
  });

  it('reports a genuine failure with its message', async () => {
    getMock.mockRejectedValue(new Error('the server exploded'));
    renderRoute('/author/pipelines/pl_1');

    expect(
      await screen.findByRole('heading', { name: 'Could not open pipeline' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('the server exploded');
  });

  /**
   * An ABORTED request must not be reported as a failure.
   *
   * Getting this test honest took two attempts, both worth recording:
   *
   * 1. Asserting `queryByRole('alert')` is null after `unmount()` proves
   *    nothing — the query returns null whatever the code does, because the
   *    tree is gone.
   * 2. Navigating pl_a → pl_b and rejecting pl_a's promise proves nothing
   *    either: `PipelineCanvasRoute` keys the inner component by id, so a
   *    param change UNMOUNTS the old one rather than re-running its effect,
   *    and React 19 makes a setState on an unmounted component a silent no-op.
   *
   * The case where the guard genuinely earns its keep is `StrictMode`, which
   * `main.tsx` really does wrap the app in: it runs the effect, cleans it up
   * (aborting request #1) and runs it again on the SAME MOUNTED component. So
   * request #1's AbortError lands on a live tree, and without the guard every
   * canvas open in development would flash "Could not open pipeline: aborted".
   * The mock therefore honours the signal the way a real `fetch` does.
   */
  it('drops an ABORTED request instead of reporting it as a failure', async () => {
    getMock.mockImplementation(
      (id: string, signal?: AbortSignal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
          setTimeout(() => resolve({ id, name: 'Nightly digest' } as never), 0);
        }),
    );

    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/author/pipelines/pl_1']}>
          <Routes>
            <Route path="/author/pipelines/:pipelineId" element={<PipelineCanvasRoute />} />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    );

    expect(await screen.findByText('canvas:pl_1:Nightly digest')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PipelineCanvasRoute — the name stays in step with a rename (#720)', () => {
  /** A store standing in for the shared one, pre-loaded with the given rows. */
  function storeWith(pipelines: { id: string; name: string }[]) {
    const store = createPipelinesStore(() =>
      Promise.resolve(pipelines.map((p) => ({ ...pipelineRow, ...p }))),
    );
    return store;
  }

  const pipelineRow = {
    id: 'pl_1',
    resourceId: 'res_pl1',
    ownerId: 'local',
    name: 'Nightly digest',
    concurrency: null,
    folder: null,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };

  function renderWithStore(store: PipelinesStore, path = '/author/pipelines/pl_1') {
    return renderWithRouter(
      <Routes>
        <Route path="/author/pipelines" element={<span>list</span>} />
        <Route
          path="/author/pipelines/:pipelineId"
          element={<PipelineCanvasRoute store={store} />}
        />
      </Routes>,
      path,
    );
  }

  /**
   * #1397 — Archive and Unarchive from the editor change which pipelines the
   * side pane lists, so the route refreshes the shared store after each. And it
   * ADOPTS the archived row: the refresh drops this pipeline from the store, so
   * the name overlay goes with it and the route's own copy must be current.
   */
  it('adopts the archived row and refreshes the list after archive and unarchive', async () => {
    const fetchList = vi
      .fn<() => Promise<Pipeline[]>>()
      .mockResolvedValueOnce([pipelineRow])
      .mockResolvedValue([]);
    const store = createPipelinesStore(fetchList);
    await act(async () => {
      await store.getState().refresh();
    });
    renderWithStore(store);
    expect(await screen.findByText('archived:false')).toBeInTheDocument();
    expect(fetchList).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Report archived' }));

    expect(await screen.findByText('archived:true')).toBeInTheDocument();
    expect(fetchList).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('canvas:pl_1:Renamed since open')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Report unarchived' }));

    expect(await screen.findByText('archived:false')).toBeInTheDocument();
    expect(fetchList).toHaveBeenCalledTimes(3);
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('re-renders the heading when the pipeline is renamed in the tree while open', async () => {
    // The defect: the canvas took its name from a ONE-SHOT `getPipeline`, so
    // renaming in the Factory resources pane left the two mounted views
    // disagreeing about the very fact the shared store exists to keep in step —
    // until a full reload.
    const store = storeWith([{ id: 'pl_1', name: 'Nightly digest' }]);
    await act(async () => {
      await store.getState().refresh();
    });
    renderWithStore(store);
    expect(await screen.findByText('canvas:pl_1:Nightly digest')).toBeInTheDocument();

    await act(async () => {
      store.setState((s) => ({
        pipelines: s.pipelines.map((p) => ({ ...p, name: 'Nightly digest v2' })),
      }));
    });
    expect(await screen.findByText('canvas:pl_1:Nightly digest v2')).toBeInTheDocument();
  });

  it('falls back to the FETCHED name when the store has no row for this id', async () => {
    // A deep link renders before (or without) any list load — the fetched name is
    // the only answer there is, and it must not be blanked by an empty store.
    const store = storeWith([]);
    renderWithStore(store);
    expect(await screen.findByText('canvas:pl_1:Nightly digest')).toBeInTheDocument();
  });
});
