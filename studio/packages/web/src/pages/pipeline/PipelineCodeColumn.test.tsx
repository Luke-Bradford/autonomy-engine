import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { IF_ACTIVITY_TYPE, PipelineVersionSchema } from '@autonomy-studio/shared';
import { createCanvasStore } from './canvasStore';
import { PipelineCodeColumn } from './PipelineCodeColumn';
import { codeFileName } from './pipelineCode';

function loadedStore() {
  const store = createCanvasStore();
  store.getState().loadVersion(
    PipelineVersionSchema.parse({
      id: 'plv_1',
      resourceId: 'res_1',
      pipelineId: 'pl_1',
      version: 1,
      params: [],
      outputs: [],
      nodes: [
        {
          id: 'n_if',
          type: IF_ACTIVITY_TYPE,
          config: { condition: '${true}' },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      containers: [],
      catalogVersion: 1,
      createdAt: 1,
    }),
  );
  return store;
}

function setup() {
  const store = loadedStore();
  const onClose = vi.fn();
  render(<PipelineCodeColumn store={store} pipelineName="Orders load" onClose={onClose} />);
  const area = screen.getByRole('textbox', { name: 'Pipeline JSON' });
  return { store, onClose, area: area as HTMLTextAreaElement };
}

describe('PipelineCodeColumn (#1573)', () => {
  it('shows the draft as JSON, and Apply of it unchanged changes nothing', async () => {
    const { store, area } = setup();
    expect(JSON.parse(area.value)).toMatchObject({ nodes: [{ id: 'n_if' }] });
    expect(screen.getByText('Valid JSON. Nothing holds Save.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Nothing to apply: the JSON matches the canvas.',
    );
    expect(store.getState().past).toHaveLength(0);
  });

  it('refuses text that is not JSON, names the line, and holds Apply', async () => {
    const { area } = setup();
    fireEvent.change(area, { target: { value: '{\n  "nodes": [,]\n}' } });
    const problems = await screen.findByRole('list', { name: 'Code problems' });
    expect(problems).toHaveTextContent(/Line 2 Refused: Not JSON/);
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(area).toHaveAttribute('aria-invalid', 'true');

    // The line button selects that line in the editor.
    await userEvent.click(screen.getByRole('button', { name: 'Line 2' }));
    expect(area).toHaveFocus();
    expect(area.value.slice(area.selectionStart, area.selectionEnd)).toBe('  "nodes": [,]');
  });

  it('applies an edited condition to the canvas, as one undo step', async () => {
    const { store, area } = setup();
    fireEvent.change(area, { target: { value: area.value.replace('${true}', '${false}') } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(store.getState().nodes[0]!.config['condition']).toBe('${false}');
    expect(screen.getByRole('status')).toHaveTextContent('Applied to the canvas. Undo reverts it.');
    store.getState().undo();
    expect(store.getState().nodes[0]!.config['condition']).toBe('${true}');
  });

  it('lists a save-check issue by line without holding Apply', async () => {
    const { area } = setup();
    fireEvent.change(area, { target: { value: area.value.replace('${true}', 'yes') } });
    expect(await screen.findByText(/Holds Save: /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('indents on Tab, and lets Tab leave after Escape', async () => {
    const { area } = setup();
    area.focus();
    area.setSelectionRange(0, 0);
    await userEvent.keyboard('{Tab}');
    expect(area.value.startsWith('  {')).toBe(true);
    expect(area).toHaveFocus();
    await userEvent.keyboard('{Escape}{Tab}');
    expect(area).not.toHaveFocus();
  });

  it('names the download after the pipeline', () => {
    expect(codeFileName('Orders load')).toBe('orders-load.pipeline.json');
    expect(codeFileName('!!!')).toBe('pipeline.pipeline.json');
  });
});

describe('PipelineCodeColumn — Changes since vN (#1573 S2)', () => {
  it('shows no changes for an untouched draft, then the typed line beside the saved one', async () => {
    const { area } = setup();
    const changes = screen.getByRole('button', { name: 'Changes since v1' });
    expect(changes).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(changes);
    expect(changes).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('code-diff-summary')).toHaveTextContent(
      'No changes: the two are the same document.',
    );
    expect(screen.queryByRole('textbox', { name: 'Pipeline JSON' })).not.toBeInTheDocument();

    // Back to the JSON, type a change, and compare again: the typed text is
    // what is set beside v1, under its own name.
    await userEvent.click(changes);
    fireEvent.change(screen.getByRole('textbox', { name: 'Pipeline JSON' }), {
      target: { value: area.value.replace('${true}', '${false}') },
    });
    await userEvent.click(changes);
    expect(screen.getByTestId('code-diff-summary')).toHaveTextContent(
      '1 line removed, 1 line added.',
    );
    const diff = screen.getByRole('region', { name: 'v1 compared with Your JSON (not applied)' });
    expect(diff).toHaveTextContent('Removed: "condition": "${true}"');
    expect(diff).toHaveTextContent('Added: "condition": "${false}"');
  });

  it('has nothing to compare with before the first save', () => {
    const store = createCanvasStore();
    store.getState().loadVersion(null);
    render(<PipelineCodeColumn store={store} pipelineName="New" onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Changes since saved' })).toBeDisabled();
  });
});
