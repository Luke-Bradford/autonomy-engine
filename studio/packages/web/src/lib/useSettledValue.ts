import { useEffect, useState } from 'react';

/**
 * #1411 OR20 — `value` once it has stopped changing for `delayMs`; until then,
 * the last value that did. At a delay of 0 every value passes straight through.
 *
 * For work too slow to redo on every keystroke: `useDeferredValue` alone moves
 * it out of the keystroke's render, but the background render still runs it as
 * one task, and on a slow machine the next keystroke waits behind that task.
 */
export function useSettledValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (delayMs === 0 || Object.is(settled, value)) return;
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs, settled]);
  // At 0 the held value is not kept current; it is read only after the delay
  // rises again, and then only until the next change settles.
  return delayMs === 0 ? value : settled;
}
