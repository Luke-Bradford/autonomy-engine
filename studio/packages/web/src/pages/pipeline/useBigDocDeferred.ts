import { useDeferredValue } from 'react';
import { useSettledValue } from '../../lib/useSettledValue';
import { CHECK_SETTLE_MS, SETTLED_CHECK_FROM } from './canvasIssues';

/**
 * #1411 OR20 — `value` as slow work on a doc of `nodeCount` activities should
 * read it. On a big doc (`SETTLED_CHECK_FROM`) it is a deferred copy, so the
 * edit or click paints first and the slow work follows in a background render;
 * with `settle`, the copy also waits for edits to pause (`CHECK_SETTLE_MS`).
 * Below that size the work keeps pace with typing, so it reads `value` itself
 * and is current in the same render: the issues, panel and picker never show
 * the state before the edit.
 */
export function useBigDocDeferred<T>(value: T, nodeCount: number, settle = false): T {
  const big = nodeCount >= SETTLED_CHECK_FROM;
  const deferred = useDeferredValue(useSettledValue(value, big && settle ? CHECK_SETTLE_MS : 0));
  return big ? deferred : value;
}
