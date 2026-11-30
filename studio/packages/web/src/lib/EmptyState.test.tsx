import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EmptyState } from './EmptyState';

// #1398 OR7 — the one empty state: a picture, what is missing, and the one
// thing to do about it.
describe('EmptyState (#1398 OR7)', () => {
  it('says what is missing under a decorative picture', () => {
    const { container } = render(<EmptyState title="No runs yet" body="Start one." />);
    expect(screen.getByText('No runs yet')).toBeInTheDocument();
    expect(screen.getByText('Start one.')).toBeInTheDocument();
    const picture = container.querySelector('svg');
    expect(picture).toHaveAttribute('aria-hidden', 'true');
  });

  it('offers its primary action', async () => {
    const onClick = vi.fn();
    render(
      <EmptyState
        title="No runs yet"
        body="Start one."
        action={
          <button type="button" onClick={onClick}>
            Open pipelines
          </button>
        }
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open pipelines' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('draws no action row when it has no action', () => {
    const { container } = render(<EmptyState title="Nothing here" body="Yet." />);
    expect(container.querySelector('.empty-state__action')).toBeNull();
  });
});
