/**
 * #1411 OR20 — the spacer row a windowed table draws in place of the rows it
 * leaves out (`useVirtualRows`), so the table keeps its full height and the
 * page's scrollbar its real length. Hidden from assistive tech: the table's
 * `aria-rowcount` already says how many rows there are. Draws nothing at 0.
 */
export function VirtualPad({ height, columns }: { height: number; columns: number }) {
  if (height <= 0) return null;
  return (
    <tr aria-hidden="true" className="virtual-pad" style={{ height: `${String(height)}px` }}>
      <td colSpan={columns} />
    </tr>
  );
}
