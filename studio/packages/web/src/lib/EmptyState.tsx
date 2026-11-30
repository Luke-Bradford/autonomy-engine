import type { ReactNode } from 'react';

/**
 * #1398 OR7 — the ONE empty state: a picture, what is missing, one line on how
 * it fills, and the one thing to do about it. A list with nothing in it says
 * so through this, rather than a bare sentence where the rows would be.
 *
 * The picture is decoration (an empty list, drawn in the palette's muted grey),
 * so it is hidden from assistive tech; the title and body say everything.
 */
export function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: ReactNode;
  /** The primary action: a button or a link, rendered as given. */
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <svg
        className="empty-state__picture"
        aria-hidden="true"
        focusable="false"
        viewBox="0 0 64 48"
      >
        <rect x="1" y="1" width="62" height="46" rx="4" />
        <line x1="10" y1="14" x2="54" y2="14" />
        <line x1="10" y1="24" x2="42" y2="24" />
        <line x1="10" y1="34" x2="48" y2="34" />
      </svg>
      <p className="empty-state__title">{title}</p>
      <p className="empty-state__body">{body}</p>
      {action !== undefined && <div className="empty-state__action">{action}</div>}
    </div>
  );
}
