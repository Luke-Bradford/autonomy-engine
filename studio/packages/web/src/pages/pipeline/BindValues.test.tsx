import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BindValueRow } from './BindValues';

/** One row in its table, as the inline source and Script block editors draw it. */
function row(props: { name: string; value: unknown; advisory?: string | null }) {
  render(
    <table>
      <tbody>
        <BindValueRow
          label="Bind value 1"
          name={props.name}
          value={props.value}
          others={[]}
          typed
          picker={undefined}
          target={{ place: (node) => node, baseline: 'stored' }}
          advisory={props.advisory ?? null}
          columnCount={3}
          onRename={vi.fn()}
          onValue={vi.fn()}
          onRemove={vi.fn()}
        />
      </tbody>
    </table>,
  );
}

/**
 * #1415 OR24 — a row's note is the description of the box it is about, and a
 * problem marks that box invalid, so a screen reader on the box hears why.
 */
describe('BindValueRow (#1415 OR24) — the note is wired to its box', () => {
  it('a name problem describes the name box, which is invalid', () => {
    row({ name: 'id', value: 'x' });
    const name = screen.getByLabelText('Bind value 1 name');
    fireEvent.change(name, { target: { value: ':id' } });
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAccessibleDescription('Leave out the leading :.');
    expect(screen.getByLabelText('Bind value 1 value')).not.toHaveAttribute('aria-invalid');
  });

  it('a value problem describes the value box, which is invalid', () => {
    row({ name: 'n', value: 5 });
    const value = screen.getByLabelText('Bind value 1 value');
    fireEvent.change(value, { target: { value: 'abc' } });
    expect(value).toHaveAttribute('aria-invalid', 'true');
    expect(value).toHaveAccessibleDescription(/number/i);
    const name = screen.getByLabelText('Bind value 1 name');
    expect(name).not.toHaveAttribute('aria-invalid');
    expect(name).not.toHaveAttribute('aria-describedby');
  });

  it('an advisory describes the name box without marking anything invalid', () => {
    row({ name: 'id', value: 'x', advisory: 'Not in the statement, so it is not bound.' });
    const name = screen.getByLabelText('Bind value 1 name');
    expect(name).toHaveAccessibleDescription('Not in the statement, so it is not bound.');
    expect(name).not.toHaveAttribute('aria-invalid');
    expect(screen.getByLabelText('Bind value 1 value')).not.toHaveAttribute('aria-invalid');
  });
});
