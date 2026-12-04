import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { KeyColumnsChoice } from './KeyColumnsChoice';
import type { ConfigField } from './configForm';

const field = {
  name: 'keyColumns',
  label: { title: 'Key columns' },
  kind: 'stringList',
} as ConfigField;

function setup(initial: string, mapped: string[]) {
  const latest = { value: initial };
  function Harness() {
    const [v, setV] = useState(initial);
    return (
      <KeyColumnsChoice
        field={field}
        value={v}
        mapped={mapped}
        onChange={(n) => {
          latest.value = n;
          setV(n);
        }}
      />
    );
  }
  render(<Harness />);
  return latest;
}

describe('KeyColumnsChoice', () => {
  it('offers the mapped sink columns and writes the ticked ones in mapping order', () => {
    const latest = setup('', ['id', 'name', 'region']);
    expect(screen.getByRole('group', { name: 'Key columns' })).toBeTruthy();
    expect(screen.getAllByRole('checkbox').map((c) => (c as HTMLInputElement).checked)).toEqual([
      false,
      false,
      false,
    ]);
    expect(screen.getByText(/primary key/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'region' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'id' }));
    expect(latest.value).toBe('id\nregion');
    expect(screen.queryByText(/primary key/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'id' }));
    expect(latest.value).toBe('region');
  });

  it('keeps a stored key the mapping no longer writes, ticked, so it can be cleared', () => {
    const latest = setup('gone', ['id']);
    const gone = screen.getByRole('checkbox', { name: 'gone' }) as HTMLInputElement;
    expect(gone.checked).toBe(true);
    fireEvent.click(gone);
    expect(latest.value).toBe('');
  });
});
