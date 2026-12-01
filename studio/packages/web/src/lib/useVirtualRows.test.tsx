import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useVirtualRows, VIRTUALIZE_FROM } from './useVirtualRows';
import { VirtualPad } from './VirtualPad';

function Table({ count }: { count: number }) {
  const { attachBody, rowCount, padTop, padBottom, indexes, rowProps } = useVirtualRows({
    count,
    rowHeight: 30,
    headerRows: 0,
  });
  return (
    <table aria-rowcount={rowCount}>
      <tbody ref={attachBody}>
        <VirtualPad height={padTop} columns={1} />
        {indexes.map((i) => (
          <tr key={i} {...rowProps(i)}>
            <td>row {i}</td>
          </tr>
        ))}
        <VirtualPad height={padBottom} columns={1} />
      </tbody>
    </table>
  );
}

/** A scroll box 300px tall, as `.content` is in the app. jsdom lays nothing
 * out, so the size is stated — on the prototype, for this box only, because the
 * hook reads it in a layout effect that runs before a parent's ref callback. */
const SCROLLER = 'test-scroller';
const sized = (el: HTMLElement) => el.classList.contains(SCROLLER);
beforeEach(() => {
  const proto = HTMLElement.prototype;
  const client = Object.getOwnPropertyDescriptor(proto, 'clientHeight')!;
  const offset = Object.getOwnPropertyDescriptor(proto, 'offsetHeight')!;
  const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')!;
  vi.spyOn(proto, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return sized(this) ? 300 : (client.get!.call(this) as number);
  });
  vi.spyOn(proto, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (sized(this)) return 300;
    // Each row is measured as it renders (tanstack reads `offsetHeight`); jsdom would say 0.
    if (this instanceof HTMLTableRowElement) return 30;
    return offset.get!.call(this) as number;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this instanceof HTMLElement && sized(this)) return new DOMRect(0, 0, 800, 300);
    return (rect.value as () => DOMRect).call(this);
  });
});

function Scroller({ count }: { count: number }) {
  return (
    <div className={SCROLLER} style={{ overflowY: 'auto', height: 300 }}>
      <Table count={count} />
    </div>
  );
}

describe('useVirtualRows', () => {
  it('renders every row of a short list, with no spacers', () => {
    render(<Scroller count={VIRTUALIZE_FROM - 1} />);
    expect(screen.getAllByRole('row')).toHaveLength(VIRTUALIZE_FROM - 1);
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-rowcount');
  });

  it('renders a window of a long list, and spacers that keep its full height', () => {
    const count = 1000;
    const { container } = render(<Scroller count={count} />);
    const drawn = screen.getAllByRole('row').filter((r) => r.getAttribute('aria-hidden') === null);
    // 300px of 30px rows plus the overscan either side: far fewer than 1000.
    expect(drawn.length).toBeGreaterThan(5);
    expect(drawn.length).toBeLessThan(50);
    expect(screen.getByText('row 0')).toBeInTheDocument();
    expect(screen.queryByText('row 999')).toBeNull();
    // Assistive tech is told the whole count, and where each drawn row sits.
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', String(count));
    expect(drawn[0]).toHaveAttribute('aria-rowindex', '1');
    const pads = container.querySelectorAll<HTMLElement>('tr[aria-hidden="true"]');
    const bottom = pads[pads.length - 1]!;
    expect(parseFloat(bottom.style.height)).toBe((count - drawn.length) * 30);
  });

  it('renders every row when the scroll box has no size (nothing to window against)', () => {
    render(<Table count={VIRTUALIZE_FROM + 50} />);
    expect(screen.getAllByRole('row')).toHaveLength(VIRTUALIZE_FROM + 50);
  });
});
