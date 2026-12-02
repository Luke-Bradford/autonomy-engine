/**
 * #1819 — React Router can hold a browser Back only on an entry that carries
 * its history index (`history.state.idx`): it reverts the Back by walking the
 * index difference, and without an index it lets the Back through and warns. A
 * hash change made outside the router (a typed URL, a pasted link, a script) is
 * an entry with no state, so the unsaved-changes guard failed open on Back to
 * or from one.
 *
 * Such an entry is a fresh push as far as the browser is concerned (it
 * truncated the forward history), so the index after the last one the router
 * reported is the true one. This stamps it before the router's own `popstate`
 * listener reads it: install BEFORE the router is created, so this listener
 * runs first, then tell it each index the router settles on.
 */
export interface HistoryIndexStamp {
  /** The index of the entry the router is now on. */
  noteIndex: (idx: number) => void;
  dispose: () => void;
}

interface RouterEntryState {
  usr: unknown;
  key: string;
  idx: number;
}

function indexOf(state: unknown): number | null {
  const idx = (state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' ? idx : null;
}

export function installHistoryIndexStamp(): HistoryIndexStamp {
  let last = indexOf(window.history.state) ?? 0;
  const onPopState = () => {
    if (indexOf(window.history.state) !== null) return;
    last += 1;
    const state: RouterEntryState = {
      usr: null,
      key: Math.random().toString(36).slice(2, 10),
      idx: last,
    };
    window.history.replaceState(state, '');
  };
  window.addEventListener('popstate', onPopState);
  return {
    noteIndex: (idx) => {
      last = idx;
    },
    dispose: () => window.removeEventListener('popstate', onPopState),
  };
}
