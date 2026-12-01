import { useCallback, useLayoutEffect, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

/**
 * #1411 OR20 — below this many rows a table renders them all. A short list
 * costs nothing to draw, and a full DOM is what find-in-page, print and the
 * unit tests (jsdom lays nothing out) all expect.
 */
export const VIRTUALIZE_FROM = 100;

/** How many rows past the visible ones are drawn either side, so a fast
 * scroll does not show blank space before the next window renders. */
const OVERSCAN = 10;

export interface VirtualRows {
  /** On the `<tbody>`: where the rows start inside the scroll box. */
  attachBody: (el: HTMLTableSectionElement | null) => void;
  /** The row indexes to render, in order. */
  indexes: number[];
  /** Heights for the `VirtualPad` rows before and after them. */
  padTop: number;
  padBottom: number;
  /** For the `<table>`'s `aria-rowcount`; undefined while every row is drawn. */
  rowCount: number | undefined;
  /** Spread on each rendered `<tr>`: measures its real height, and gives its
   * `aria-rowindex` while the list is windowed. */
  /** Bring a row into view. True when the list is windowed and the scroll was
   * asked for; false when every row is drawn, so the caller scrolls the row's
   * own element as it would without windowing. */
  scrollToIndex: (index: number) => boolean;
  rowProps: (index: number) => {
    ref?: (el: HTMLTableRowElement | null) => void;
    'data-index'?: number;
    'aria-rowindex'?: number;
  };
}

/**
 * The box the rows scroll in: the app's `<main>` (`.content`, the one element
 * that scrolls a page — `shell.css`). Not simply the nearest ancestor whose
 * computed `overflow-y` is `auto`: a wrapper that sets only `overflow-x` (the
 * runs grid's) computes `overflow-y: auto` too, without being what scrolls.
 * Outside the shell (a component rendered alone), the nearest such ancestor.
 */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  const main = el?.closest('main');
  if (main) return main;
  for (let at = el?.parentElement ?? null; at !== null; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if (overflowY === 'auto' || overflowY === 'scroll') return at;
  }
  return null;
}

/**
 * #1411 OR20 — window a long table's rows against the page's own scroll box,
 * with tanstack-virtual.
 *
 * The table stays a `<table>`: the rows drawn sit between two spacer rows
 * (`VirtualPad`) whose heights stand in for the rows not drawn, so the column
 * widths, sticky header and the page's single scrollbar all behave as before.
 * Rows are measured as they render, so a row that wraps or expands keeps its
 * real height; `rowHeight` is only the estimate for rows not yet seen.
 *
 * Every row is drawn when the list is short (`VIRTUALIZE_FROM`) or when there
 * is no sized scroll box to window against.
 */
export function useVirtualRows({
  count,
  rowHeight,
  headerRows = 1,
}: {
  count: number;
  rowHeight: number;
  /** Rows in the `<thead>`, for `aria-rowcount` and `aria-rowindex`. */
  headerRows?: number;
}): VirtualRows {
  // A callback ref into state, not a ref object: the layout effect below then
  // runs once the body is attached, and the result carries no ref to read.
  const [body, attachBody] = useState<HTMLTableSectionElement | null>(null);
  const [scroller, setScroller] = useState<{ el: HTMLElement; margin: number } | null>(null);
  const long = count >= VIRTUALIZE_FROM;

  // Where the scroll box is, and how far down it the rows begin: the rows are
  // not at its top (the page header and filters are above them), so their
  // offsets are measured from there (`scrollMargin`).
  useLayoutEffect(() => {
    if (!long) return;
    const el = scrollParent(body);
    if (el === null || body === null || el.clientHeight === 0) {
      setScroller(null);
      return;
    }
    const margin = body.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    setScroller((prev) =>
      prev !== null && prev.el === el && prev.margin === margin ? prev : { el, margin },
    );
  }, [long, count, body]);

  const windowed = long && scroller !== null;
  const virtualizer = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    count: windowed ? count : 0,
    getScrollElement: () => scroller?.el ?? null,
    estimateSize: () => rowHeight,
    overscan: OVERSCAN,
    scrollMargin: scroller?.margin ?? 0,
    initialRect: scroller
      ? { width: scroller.el.clientWidth, height: scroller.el.clientHeight }
      : undefined,
    enabled: windowed,
  });

  const measure = virtualizer.measureElement;
  const allProps = useCallback(() => ({}), []);
  const windowProps = useCallback(
    (index: number) => ({
      ref: measure,
      'data-index': index,
      'aria-rowindex': index + headerRows + 1,
    }),
    [measure, headerRows],
  );

  const items = windowed ? virtualizer.getVirtualItems() : [];
  const scrollToIndex = useCallback(
    (index: number) => {
      if (!windowed || items.length === 0) return false;
      virtualizer.scrollToIndex(index, { align: 'center' });
      return true;
    },
    [windowed, items.length, virtualizer],
  );
  if (items.length === 0) {
    return {
      attachBody,
      indexes: Array.from({ length: count }, (_, i) => i),
      padTop: 0,
      padBottom: 0,
      rowCount: undefined,
      scrollToIndex,
      rowProps: allProps,
    };
  }
  const margin = scroller?.margin ?? 0;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  return {
    attachBody,
    indexes: items.map((item) => item.index),
    padTop: first.start - margin,
    padBottom: Math.max(0, virtualizer.getTotalSize() - (last.end - margin)),
    rowCount: count + headerRows,
    scrollToIndex,
    rowProps: windowProps,
  };
}
