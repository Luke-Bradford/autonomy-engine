import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSettledValue } from './useSettledValue';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useSettledValue', () => {
  it('passes every value straight through at a delay of 0', () => {
    const { result, rerender } = renderHook(({ v }) => useSettledValue(v, 0), {
      initialProps: { v: 'a' },
    });
    expect(result.current).toBe('a');
    rerender({ v: 'b' });
    expect(result.current).toBe('b');
  });

  it('holds the last settled value until changes stop for the delay', () => {
    const { result, rerender } = renderHook(({ v }) => useSettledValue(v, 250), {
      initialProps: { v: 'a' },
    });
    expect(result.current).toBe('a');
    rerender({ v: 'ab' });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender({ v: 'abc' });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    // 400 ms of typing, never 250 ms apart: still the first value.
    expect(result.current).toBe('a');
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(result.current).toBe('abc');
  });

  it('catches up at once when the delay drops to 0', () => {
    const { result, rerender } = renderHook(({ v, ms }) => useSettledValue(v, ms), {
      initialProps: { v: 'a', ms: 250 },
    });
    rerender({ v: 'b', ms: 250 });
    expect(result.current).toBe('a');
    rerender({ v: 'b', ms: 0 });
    expect(result.current).toBe('b');
  });
});
