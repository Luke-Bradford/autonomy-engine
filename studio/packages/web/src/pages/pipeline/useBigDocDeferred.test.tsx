import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { CHECK_SETTLE_MS, SETTLED_CHECK_FROM } from './canvasIssues';
import { useBigDocDeferred } from './useBigDocDeferred';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Every value the hook returned, render by render, after the first. */
function renders(nodeCount: number, settle: boolean) {
  const seen: string[] = [];
  const hook = renderHook(
    ({ v }) => {
      const out = useBigDocDeferred(v, nodeCount, settle);
      seen.push(out);
      return out;
    },
    { initialProps: { v: 'a' } },
  );
  seen.length = 0;
  return { seen, ...hook };
}

describe('useBigDocDeferred', () => {
  it('gives a small doc the new value in the edit’s own render', () => {
    const { seen, rerender } = renders(SETTLED_CHECK_FROM - 1, true);
    rerender({ v: 'b' });
    // Never the value before the edit: a test or a reader sees it current.
    expect(seen).not.toContain('a');
    expect(seen.at(-1)).toBe('b');
  });

  it('paints a big doc’s edit first and catches up in a later render', () => {
    const { seen, rerender, result } = renders(SETTLED_CHECK_FROM, false);
    rerender({ v: 'b' });
    expect(seen[0]).toBe('a');
    expect(result.current).toBe('b');
  });

  it('with settle, waits for a big doc’s edits to pause', () => {
    const { rerender, result } = renders(SETTLED_CHECK_FROM, true);
    rerender({ v: 'b' });
    expect(result.current).toBe('a');
    act(() => {
      vi.advanceTimersByTime(CHECK_SETTLE_MS);
    });
    expect(result.current).toBe('b');
  });
});
