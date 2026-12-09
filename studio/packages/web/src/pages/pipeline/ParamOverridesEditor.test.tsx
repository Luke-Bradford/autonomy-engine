import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ConnectionPublic } from '@autonomy-studio/shared';
import { ParamOverridesEditor } from './ParamOverridesEditor';
import { connectionOverrideResource } from './paramOverrides';

const files = connectionOverrideResource({
  id: 'c1',
  ownerId: 'o',
  name: 'Files',
  kind: 'fs',
  config: { roots: ['/data'], maxBytes: 1000 },
  parameters: ['maxBytes'],
} as unknown as ConnectionPublic);

function editor(value: Record<string, unknown>) {
  render(
    <ParamOverridesEditor
      legend="Connection overrides"
      noun="connection"
      resource={files}
      value={value}
      onChange={vi.fn()}
      picker={undefined}
      place={(node) => node}
    />,
  );
  return screen.getByRole('textbox');
}

/**
 * #1415 OR24 — an override row's problem is its input's description and marks
 * it invalid, so the input itself says what a run will refuse.
 */
describe('ParamOverridesEditor (#1415 OR24) — a problem is wired to its input', () => {
  it('a value the run would refuse describes the input, which is invalid', () => {
    const input = editor({ maxBytes: '4x' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(/number/);
  });

  it('a good value leaves the input valid and undescribed', () => {
    const input = editor({ maxBytes: 5 });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');
  });
});
