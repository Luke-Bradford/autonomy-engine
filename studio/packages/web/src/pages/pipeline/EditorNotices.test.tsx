import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TRIGGERS_STAY_DISABLED_NOTE } from '../../api/pipelines';
import { ArchivedNotice, SaveConflictNotice } from './EditorNotices';

/** #1398 OR7 — the editor's standing notices, split out of `PipelineCanvas`. */
describe('ArchivedNotice (#907)', () => {
  afterEach(cleanup);

  it('says saving is refused, in the shared triggers clause, and unarchives', () => {
    const onUnarchive = vi.fn();
    render(<ArchivedNotice unarchiving={false} error={null} onUnarchive={onUnarchive} />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(
      `This pipeline is archived, so saving is refused. Unarchive it to edit again — ${TRIGGERS_STAY_DISABLED_NOTE}.`,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive pipeline' }));
    expect(onUnarchive).toHaveBeenCalledOnce();
  });

  it('shows a failed unarchive, and locks the button while one runs', () => {
    render(<ArchivedNotice unarchiving error="network down" onUnarchive={vi.fn()} />);
    expect(screen.getByText('Unarchive failed: network down')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Unarchiving…' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('SaveConflictNotice (#904)', () => {
  afterEach(cleanup);

  it('offers the landed version and a save over it', () => {
    const onPreview = vi.fn();
    const onSaveAnyway = vi.fn();
    render(
      <SaveConflictNotice
        version={7}
        onPreview={onPreview}
        previewLocked={false}
        previewReason={null}
        onSaveAnyway={onSaveAnyway}
        saveReason={null}
      />,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Preview v7' }));
    expect(onPreview).toHaveBeenCalledOnce();
    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[1]!);
    expect(onSaveAnyway).toHaveBeenCalledOnce();
  });

  it('gives each locked button its reason', () => {
    render(
      <SaveConflictNotice
        version={7}
        onPreview={vi.fn()}
        previewLocked
        previewReason="Restoring…"
        onSaveAnyway={vi.fn()}
        saveReason="Fix 1 validation issue first."
      />,
    );
    const [preview, save] = screen.getAllByRole('button') as HTMLButtonElement[];
    expect(preview!.disabled).toBe(true);
    expect(preview!.title).toBe('Restoring…');
    expect(save!.disabled).toBe(true);
    expect(save!.title).toBe('Fix 1 validation issue first.');
  });
});
