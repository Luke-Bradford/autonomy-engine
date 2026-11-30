import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Skeleton } from './Skeleton';

// #1398 OR7 — the one loading placeholder: grey bars in the shape of what is
// loading, named by the same words the page used to print while it loaded.
describe('Skeleton (#1398 OR7)', () => {
  it('is a busy status named by its label', () => {
    render(<Skeleton label="Loading runs…" shape="table" />);
    const status = screen.getByRole('status', { name: 'Loading runs…' });
    expect(status).toHaveAttribute('aria-busy', 'true');
    // The words are still on the page for a screen reader, and for any check
    // that looked for them before the bars replaced them.
    expect(screen.getByText('Loading runs…')).toBeInTheDocument();
  });

  it('draws its bars for the eye only', () => {
    const { container } = render(<Skeleton label="Loading pipeline…" shape="canvas" />);
    const bars = container.querySelector('.skeleton__bars');
    expect(bars).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelectorAll('.skeleton__bar').length).toBeGreaterThan(0);
  });

  it.each(['page', 'table', 'list', 'canvas'] as const)('takes the %s shape', (shape) => {
    const { container } = render(<Skeleton label="Loading…" shape={shape} />);
    expect(container.firstElementChild).toHaveClass('skeleton', `skeleton--${shape}`);
  });
});
