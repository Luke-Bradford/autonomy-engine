import { Fragment, type ReactNode } from 'react';
import { VirtualPad } from './VirtualPad';

/**
 * #1411 OR20 — a windowed table's drawn rows, each after the spacer for any
 * rows skipped just above it (`useVirtualRows`'s `gapBefore`: only beside the
 * row it keeps drawn for focus, so nearly always nothing).
 */
export function gappedRows(
  indexes: readonly number[],
  gapBefore: (index: number) => number,
  columns: number,
  keyOf: (index: number) => string,
  draw: (index: number) => ReactNode,
): ReactNode[] {
  return indexes.map((i) => (
    <Fragment key={keyOf(i)}>
      <VirtualPad height={gapBefore(i)} columns={columns} />
      {draw(i)}
    </Fragment>
  ));
}
