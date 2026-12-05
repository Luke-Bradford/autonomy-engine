import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { FieldPicker, PickerTarget } from './ConfigFieldControl';
import { FieldFlyout } from './FieldFlyout';

/** #1286 — the one place a text control's expression flyout is gated and wired. */
const picker: FieldPicker = {
  describe: (s) => s.name ?? s.ref,
  resolve: () => ({ mode: 'insert', suggestions: [] }),
  wraps: () => [],
  examples: () => ({ mode: 'insert', choices: [] }) as never,
};
const target = { kind: 'field', name: 'task' } as unknown as PickerTarget;
const caret = { insert: (text: string) => text, functionOptions: () => null } as never;

describe('FieldFlyout', () => {
  it('renders nothing without a picker', () => {
    const { container } = render(
      <FieldFlyout
        caret={caret}
        picker={undefined}
        target={target}
        text=""
        onChange={() => {}}
        fieldName="Task"
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without a target', () => {
    const { container } = render(
      <FieldFlyout
        caret={caret}
        picker={picker}
        target={undefined}
        text=""
        onChange={() => {}}
        fieldName="Task"
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('offers the toggle, named for the field, given both', () => {
    render(
      <FieldFlyout
        caret={caret}
        picker={picker}
        target={target}
        text=""
        onChange={() => {}}
        fieldName="Task"
      />,
    );
    expect(screen.getByRole('button', { name: 'Insert reference into Task' })).toBeTruthy();
  });
});
