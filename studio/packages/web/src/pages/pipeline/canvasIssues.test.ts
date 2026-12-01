import { type Param } from '@autonomy-studio/shared';
import { describe, expect, it } from 'vitest';
import {
  blockingIssues,
  CHECK_SETTLE_MS,
  checkSettleMs,
  SETTLED_CHECK_FROM,
  staleCheckRefusal,
  type CheckedDoc,
} from './canvasIssues';

function param(over: Partial<Param> = {}): Param {
  return { name: 'p', type: 'string', required: false, ...over };
}

function doc(over: Partial<CheckedDoc> = {}): CheckedDoc {
  return {
    nodes: [],
    edges: [],
    containers: [],
    params: [],
    outputs: [],
    variables: [],
    description: '',
    annotations: [],
    globals: [],
    ...over,
  };
}

describe('blockingIssues', () => {
  it('finds none on an empty doc', () => {
    expect(blockingIssues(doc())).toEqual([]);
  });

  it('includes the name rules, which validateCanvas does not run', () => {
    expect(blockingIssues(doc({ params: [param({ name: '' })] }))).toEqual([
      'param #1 has no name',
    ]);
  });
});

/**
 * #1411 OR20 — validation reads a DEFERRED copy of the doc, so for a moment
 * after an edit the Save button can be gated on the doc before it. The save
 * itself re-checks the live doc in exactly that window.
 */
describe('staleCheckRefusal', () => {
  it('lets the save through when the check is of this very doc', () => {
    const live = doc({ params: [param({ name: '' })] });
    // Same identity: the gate on the button already saw these issues.
    expect(staleCheckRefusal(live, live)).toBeNull();
  });

  it('lets the save through when the live doc is valid', () => {
    expect(staleCheckRefusal(doc(), doc({ params: [param()] }))).toBeNull();
  });

  it('refuses a live doc the deferred check has not caught up with', () => {
    expect(staleCheckRefusal(doc(), doc({ params: [param({ name: '' })] }))).toBe(
      'Fix the 1 validation issue(s) in the Problems panel to save.',
    );
  });
});

describe('checkSettleMs', () => {
  it('checks a small doc on every edit, and a big one once edits pause', () => {
    expect(checkSettleMs(SETTLED_CHECK_FROM - 1)).toBe(0);
    expect(checkSettleMs(SETTLED_CHECK_FROM)).toBe(CHECK_SETTLE_MS);
  });
});
