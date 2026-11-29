import type { ReactNode } from 'react';
import { AboutHelp } from '../../lib/HelpDisclosure';

/**
 * #1694 OR42 — a property panel's one header row, shared by the activity and
 * container panels: the name, the type id (the one place it shows), what the
 * type is behind a `?` (labels, not prose), and the panel's acts at the row's
 * right end. The `?` also links the type's Azure Data Factory page (#1573 S4).
 */
export function PanelHeader({
  name,
  type,
  about,
  children,
}: {
  name: ReactNode;
  type: string;
  /**
   * The palette's sentence for the type; none draws no `?`. `docsUrl` (#1573
   * S4) is the type's Azure Data Factory page, linked under the sentence; `null`
   * or absent, the type has none.
   */
  about?: { title: string; noteId: string; body: ReactNode; docsUrl?: string | null };
  /** The acts on the whole panel. */
  children?: ReactNode;
}) {
  return (
    <div className="property-panel__header">
      <h2>{name}</h2>
      <code className="property-panel__type">{type}</code>
      {about !== undefined && (
        <AboutHelp name={about.title} noteId={about.noteId}>
          {about.body}
          {typeof about.docsUrl === 'string' && (
            <>
              {' '}
              {/* A new tab, away from an editor that may hold unsaved work. */}
              <a href={about.docsUrl} target="_blank" rel="noopener noreferrer">
                Azure Data Factory docs
                <span className="visually-hidden"> (opens in a new tab)</span>
              </a>
            </>
          )}
        </AboutHelp>
      )}
      {children !== undefined && <span className="property-panel__actions">{children}</span>}
    </div>
  );
}
