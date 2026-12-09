import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { EditorMoreMenu } from './EditorMoreMenu';
import type { BadgePart } from './editorState';

/** #1398 OR7 — the editor header's ⋯ menu, split out of `PipelineCanvas`. */
function renderMenu(props: Partial<Parameters<typeof EditorMoreMenu>[0]> = {}) {
  const calls = {
    onValidate: vi.fn(),
    onOpenGit: vi.fn(),
    onArrange: vi.fn(),
    onToggleHistory: vi.fn(),
    onExport: vi.fn(),
    onArchive: vi.fn(),
  };
  render(
    <FluentProvider theme={webLightTheme}>
      <EditorMoreMenu
        id="more"
        validateFolded={false}
        validateReason={null}
        gitFolded={false}
        gitBadge={null}
        arrangeReason={null}
        historyDisabled={false}
        historyReason={null}
        historyOpen={false}
        dirty={false}
        archiveReason={null}
        {...calls}
        {...props}
      />
    </FluentProvider>,
  );
  return calls;
}

const behind: BadgePart = {
  label: '2 behind',
  detail: 'The branch has 2 commits you do not.',
  tone: 'warning',
};

describe('EditorMoreMenu (#1397)', () => {
  afterEach(cleanup);

  it('lists the less common acts, and each one acts', async () => {
    const user = userEvent.setup();
    const calls = renderMenu();
    await user.click(screen.getByRole('button', { name: 'More pipeline actions' }));
    const items = (await screen.findAllByRole('menuitem')).map((el) => el.textContent);
    expect(items).toEqual(['Arrange', 'Show version history', 'Export', 'Archive']);
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(calls.onArchive).toHaveBeenCalledOnce();
  });

  it('takes Validate and the git part in while the row is too narrow', async () => {
    const user = userEvent.setup();
    const calls = renderMenu({ validateFolded: true, gitFolded: true, gitBadge: behind });
    // A git state that needs attention keeps saying so on the button.
    const button = screen.getByRole('button', { name: 'More pipeline actions (git: 2 behind)' });
    expect(button.dataset.tone).toBe('warning');
    await user.click(button);
    const items = (await screen.findAllByRole('menuitem')).map((el) => el.textContent);
    expect(items.slice(0, 2)).toEqual(['Validate', expect.stringContaining('Git: 2 behind')]);
    await user.click(screen.getByRole('menuitem', { name: /Git: 2 behind/ }));
    expect(calls.onOpenGit).toHaveBeenCalledOnce();
  });

  it('says why Archive is refused, and does not archive', async () => {
    const user = userEvent.setup();
    const calls = renderMenu({ archiveReason: 'This pipeline is already archived.' });
    await user.click(screen.getByRole('button', { name: 'More pipeline actions' }));
    const archive = await screen.findByRole('menuitem', { name: /Archive/ });
    expect(archive.textContent).toContain('This pipeline is already archived.');
    await user.click(archive);
    expect(calls.onArchive).not.toHaveBeenCalled();
  });
});
