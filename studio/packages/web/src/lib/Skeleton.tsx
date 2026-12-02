import { useId } from 'react';
import { Status } from '../shell/announcer';

/** What is loading, which decides the bars drawn in its place. */
export type SkeletonShape = 'page' | 'table' | 'list' | 'canvas';

/** How many bars each shape draws: enough to read as its shape, no more. */
const BARS: Record<SkeletonShape, number> = { page: 4, table: 6, list: 4, canvas: 1 };

/**
 * #1398 OR7 — the ONE loading placeholder: grey bars in the shape of what is
 * loading, where the page used to print "Loading runs…" or nothing at all.
 *
 * The bars show only after `--skeleton-delay` (`.skeleton` in `index.css`), so
 * a load that ends at once flashes nothing, and a slow one never leaves the
 * page blank past it. They are decoration: the status is named by `label`,
 * which stays in the page as visually hidden text, the same words the page
 * printed before.
 */
export function Skeleton({ label, shape }: { label: string; shape: SkeletonShape }) {
  const labelId = useId();
  return (
    <Status
      as="div"
      className={`skeleton skeleton--${shape}`}
      aria-busy="true"
      aria-labelledby={labelId}
    >
      <span id={labelId} className="visually-hidden">
        {label}
      </span>
      <div className="skeleton__bars" aria-hidden="true">
        {Array.from({ length: BARS[shape] }, (_, i) => (
          <div key={i} className="skeleton__bar" />
        ))}
      </div>
    </Status>
  );
}
