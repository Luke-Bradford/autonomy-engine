import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReactFlowProvider } from '@xyflow/react';
import { PipelineVersionSchema } from '@autonomy-studio/shared';
import { renderWithRouter } from '../../testing/renderWithRouter';
import { emptyNodeCost, type NodeActivity } from '../runs/runSummary';
import { FlowCanvas } from './FlowCanvas';
import { createCanvasStore } from './canvasStore';
import { EditorRunDrawer, EditorRunProvider } from './editorRun';
import { EditorRunContext, useEditorRunNode, type EditorRunView } from './editorRunContext';
import type { RunStreamState } from '../runs/useRunStream';

const streamNow = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../runs/useRunStream', () => ({ useRunStream: () => streamNow.value }));

/**
 * #1395 OR4 slice 2 — the run the editor started, drawn over the AUTHORING
 * canvas and in its dock. The streaming half (`EditorRunProvider`) is the run
 * page's own fold and is exercised end to end by `e2e/editor-run.spec.ts`; these
 * pin what the canvas and the drawer do with a given view.
 */

function row(over: Partial<NodeActivity> & { nodeId: string }): NodeActivity {
  return {
    cost: emptyNodeCost(),
    costSpansInstances: false,
    toolCalls: [],
    captures: [],
    status: 'pending',
    warningCount: 0,
    attempts: 0,
    outputs: 0,
    lastOutputName: undefined,
    lastOutput: undefined,
    error: undefined,
    failureKind: undefined,
    failureCode: undefined,
    datasetAddresses: undefined,
    input: undefined,
    params: undefined,
    expressions: undefined,
    datasetSnapshots: undefined,
    evaluation: undefined,
    errorDetail: undefined,
    callParams: undefined,
    inputInstanceId: undefined,
    outputValues: undefined,
    copiedFromRunId: undefined,
    copiedChildRunId: undefined,
    inactive: undefined,
    variableWrite: undefined,
    instanceId: undefined,
    startedAtMs: undefined,
    endedAtMs: undefined,
    spans: [],
    childRunIds: [],
    ...over,
  };
}

function view(over: Partial<EditorRunView> = {}): EditorRunView {
  return {
    runId: 'run_1',
    overlay: new Map(),
    nodes: [],
    status: 'running',
    live: true,
    nameOf: () => null,
    typeOf: () => null,
    descriptionOf: () => null,
    ...over,
  };
}

function mountCanvas(run: EditorRunView | null) {
  const store = createCanvasStore();
  store.getState().loadVersion(
    PipelineVersionSchema.parse({
      id: 'plv_1',
      resourceId: 'res_plv1',
      pipelineId: 'pl_1',
      version: 1,
      params: [],
      outputs: [],
      nodes: [
        { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
        { id: 'n_b', type: 'http_request', config: {}, position: { x: 0, y: 160 } },
      ],
      edges: [],
      containers: [{ id: 'c_1', kind: 'stage', children: ['n_a', 'n_b'] }],
      catalogVersion: 1,
      createdAt: 1,
    }),
  );
  return render(
    <EditorRunContext.Provider value={run}>
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>
    </EditorRunContext.Provider>,
  );
}

function box(container: HTMLElement, id: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"] .flow-node`);
  expect(el, `no rendered node ${id}`).not.toBeNull();
  return el!;
}

describe('the authoring canvas under an editor run', () => {
  it('draws each node’s status and measured facts under its card, in the monitor’s words', () => {
    const { container } = mountCanvas(
      view({
        overlay: new Map([
          ['n_a', { type: 'http_request', status: 'success', tone: 'success', facts: '1.5s' }],
        ]),
      }),
    );
    const a = box(container, 'n_a');
    expect(a.dataset['runStatus']).toBe('success');
    const chip = a.querySelector('[data-testid="node-run-status"]');
    expect(chip?.className).toBe('flow-node-run flow-node-run--success');
    expect(chip?.textContent).toBe('success1.5s');
    // A node the run has no entry for says nothing, rather than a guess.
    expect(box(container, 'n_b').querySelector('[data-testid="node-run-status"]')).toBeNull();
  });

  it('declines an entry for a node the draft has RE-TYPED since the run’s version', () => {
    const { container } = mountCanvas(
      view({
        overlay: new Map([
          ['n_a', { type: 'copy', status: 'success', tone: 'success', facts: '3 rows' }],
        ]),
      }),
    );
    const a = box(container, 'n_a');
    expect(a.dataset['runStatus']).toBeUndefined();
    expect(a.querySelector('[data-testid="node-run-status"]')).toBeNull();
  });

  it('adds a container’s status and progress to its label, as the monitor’s box does', () => {
    const { container } = mountCanvas(
      view({
        overlay: new Map([
          ['c_1', { type: 'stage', status: 'running', tone: 'running', facts: 'round 2' }],
        ]),
      }),
    );
    expect(container.querySelector('.flow-container-label')?.textContent).toBe(
      'Stage 1 · running · round 2',
    );
  });

  it('declines a container entry once the draft’s box is a different KIND', () => {
    const { container } = mountCanvas(
      view({
        overlay: new Map([
          ['c_1', { type: 'loop', status: 'running', tone: 'running', facts: null }],
        ]),
      }),
    );
    expect(container.querySelector('.flow-container-label')?.textContent).toBe('Stage 1');
    expect(container.querySelector('.flow-container')?.getAttribute('data-run-status')).toBeNull();
  });

  it('draws nothing at all with no run', () => {
    const { container } = mountCanvas(null);
    expect(container.querySelector('[data-testid="node-run-status"]')).toBeNull();
    expect(container.querySelector('.flow-container-label')?.textContent).toBe('Stage 1');
  });
});

describe('EditorRunDrawer', () => {
  const run = view({
    nodes: [
      row({
        nodeId: 'n_a',
        status: 'success',
        attempts: 1,
        outputValues: { status: 200 },
      }),
    ],
    status: 'success',
    live: false,
    nameOf: (id) => (id === 'n_a' ? 'HTTP request 1' : null),
    typeOf: (id) => (id === 'n_a' ? 'http_request' : null),
    descriptionOf: (id) => (id === 'n_a' ? 'Fetches the orders' : null),
  });

  function mountDrawer(
    value: EditorRunView | null,
    nodeId: string | null,
    type: string | null = 'http_request',
  ) {
    return renderWithRouter(
      <EditorRunContext.Provider value={value}>
        <EditorRunDrawer nodeId={nodeId} type={type} />
      </EditorRunContext.Provider>,
    );
  }

  it('shows the selected node’s part in the run, and the way to the whole run', () => {
    mountDrawer(run, 'n_a');
    expect(screen.getByRole('region', { name: 'Node HTTP request 1' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open full run' }).getAttribute('href')).toContain(
      'run_1',
    );
  });

  it("#1600 C0b — shows the run version's description of the node", () => {
    mountDrawer(run, 'n_a');
    const panel = screen.getByRole('region', { name: 'Node HTTP request 1' });
    expect(panel.textContent).toContain('Fetches the orders');
  });

  it('#1449 — names the activity type of the node', () => {
    mountDrawer(run, 'n_a');
    const panel = screen.getByRole('region', { name: 'Node HTTP request 1' });
    expect(panel.querySelector('.node-type')?.textContent).toBe('Type HTTP request http_request');
  });

  it('shows nothing for a node the run has no row for, or with no run', () => {
    const { container } = mountDrawer(run, 'n_b');
    expect(container.innerHTML).toBe('');
    const again = mountDrawer(null, 'n_a');
    expect(again.container.innerHTML).toBe('');
  });

  it('shows nothing for a node the draft has RE-TYPED since the run — as the chip does', () => {
    // `run` has a ROW for `n_a` and NO overlay entry, i.e. the fold ahead of the
    // projection: the guard reads the version, so it holds then too.
    expect(run.overlay.size).toBe(0);
    expect(mountDrawer(run, 'n_a', 'copy').container.innerHTML).toBe('');
    expect(mountDrawer(run, 'n_a', 'http_request').container.innerHTML).not.toBe('');
  });

  it('Close hides it for that node', async () => {
    const { container } = mountDrawer(run, 'n_a');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(container.innerHTML).toBe('');
  });
});

/* #1431 — the provider's two edges: a stream that fails says so, and a box the
   draft has changed since the run wears none of that run's status. */
describe('EditorRunProvider', () => {
  const version = PipelineVersionSchema.parse({
    id: 'plv_1',
    resourceId: 'res_plv1',
    pipelineId: 'pl_1',
    version: 1,
    params: [],
    outputs: [],
    nodes: [{ id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } }],
    edges: [],
    containers: [],
    catalogVersion: 1,
    createdAt: 1,
  });
  const run = { runId: 'run_1', version };

  function storeOf() {
    const store = createCanvasStore();
    store.getState().loadVersion(version);
    return store;
  }

  function Probe() {
    return <p data-testid="probe">{useEditorRunNode('n_a')?.status ?? 'none'}</p>;
  }

  function stream(over: Partial<RunStreamState>): RunStreamState {
    return { events: [], phase: 'live', error: undefined, replayComplete: true, ...over };
  }

  it('reports a stream that failed, and clears it when the run goes', () => {
    streamNow.value = stream({ phase: 'error', error: 'run not found' });
    const seen: (string | null)[] = [];
    const onStreamError = (m: string | null) => seen.push(m);
    const { rerender } = render(
      <EditorRunProvider run={run} store={storeOf()} onStreamError={onStreamError}>
        <Probe />
      </EditorRunProvider>,
    );
    expect(seen.at(-1)).toBe('Could not stream the run: run not found');
    rerender(
      <EditorRunProvider run={null} store={storeOf()} onStreamError={onStreamError}>
        <Probe />
      </EditorRunProvider>,
    );
    expect(seen.at(-1)).toBeNull();
  });

  it('says nothing while the stream is healthy', () => {
    streamNow.value = stream({});
    const seen: (string | null)[] = [];
    render(
      <EditorRunProvider run={run} store={storeOf()} onStreamError={(m) => seen.push(m)}>
        <Probe />
      </EditorRunProvider>,
    );
    expect(seen.every((m) => m === null)).toBe(true);
  });

  it('drops a node’s status once its config is edited since the run', () => {
    streamNow.value = stream({
      events: [
        {
          id: 'e0',
          runId: 'run_1',
          seq: 0,
          ts: 1,
          type: 'run.started',
          payload: { type: 'run.started', runId: 'run_1', pipelineVersionId: 'plv_1', params: {} },
        },
      ] as never,
    });
    const store = storeOf();
    render(
      <EditorRunProvider run={run} store={store} onStreamError={() => {}}>
        <Probe />
      </EditorRunProvider>,
    );
    expect(screen.getByTestId('probe').textContent).not.toBe('none');
    act(() => {
      store.setState({
        nodes: store.getState().nodes.map((n) => ({ ...n, config: { url: 'https://other' } })),
      });
    });
    expect(screen.getByTestId('probe').textContent).toBe('none');
  });
});

describe('a container box under an editor run (#1431)', () => {
  it('takes the monitor’s tone class for its status', () => {
    const { container } = mountCanvas(
      view({
        overlay: new Map([
          ['c_1', { type: 'stage', status: 'failure', tone: 'failure', facts: null }],
        ]),
      }),
    );
    expect(
      container.querySelector('.flow-container')?.classList.contains('run-container-failure'),
    ).toBe(true);
  });

  it('keeps its label on one line, over the child cards', () => {
    const css = readFileSync(resolve(__dirname, '../../styles/canvas.css'), 'utf8');
    const rule = /\.flow-container-label \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('white-space: nowrap');
  });
});
