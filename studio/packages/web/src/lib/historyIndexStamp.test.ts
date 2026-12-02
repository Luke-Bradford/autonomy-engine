import { afterEach, describe, expect, it } from 'vitest';
import { installHistoryIndexStamp } from './historyIndexStamp';

/** What a router-less hash change leaves behind: an entry with no state. */
function foreignEntry() {
  window.history.replaceState(null, '', '#/foreign');
  window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
}

describe('installHistoryIndexStamp (#1819)', () => {
  let remove: (() => void) | undefined;
  afterEach(() => {
    remove?.();
    window.history.replaceState(null, '', '#/');
  });

  it('gives an entry the router did not create the next index after the last one the router reported', () => {
    const stamp = installHistoryIndexStamp();
    remove = stamp.dispose;
    stamp.noteIndex(4);
    foreignEntry();
    expect(window.history.state).toMatchObject({ idx: 5 });
  });

  it('leaves an entry that already has an index alone', () => {
    const stamp = installHistoryIndexStamp();
    remove = stamp.dispose;
    stamp.noteIndex(4);
    window.history.replaceState({ usr: null, key: 'k', idx: 2 }, '', '#/mine');
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(window.history.state).toMatchObject({ idx: 2 });
  });

  it('keeps the next foreign entry counting on from the stamp it just gave', () => {
    const stamp = installHistoryIndexStamp();
    remove = stamp.dispose;
    stamp.noteIndex(1);
    foreignEntry();
    foreignEntry();
    expect(window.history.state).toMatchObject({ idx: 3 });
  });
});
