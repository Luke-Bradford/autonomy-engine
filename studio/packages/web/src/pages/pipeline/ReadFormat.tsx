import { useEffect, useRef, useState } from 'react';
import type { InlineDataset } from '@autonomy-studio/shared';
import { sniffDatasetFile } from '../../api/datasets';
import { withSniffedFormat } from './inlineSource';
import { Status } from '../../shell/announcer';

/**
 * #1478 OR30 — an inline file's **Read format from file**: the delimiter,
 * quote, escape, header row and encoding its first bytes suggest
 * (`POST /api/datasets/sniff`), written into the fields for the author to keep
 * or change. One click is one undo step. The read is confined to the bound
 * connection's allowed folders by the server, and answers the format only.
 *
 * The answer applies to the node as it is THEN, and only when its path is still
 * the one that was read, so typing during the read is not overwritten.
 */
export function ReadFormat({
  inline,
  connectionId,
  write,
}: {
  inline: InlineDataset;
  /** `undefined` when the source connection is not a saved one (unset, or a `${}`). */
  connectionId: string | undefined;
  write: (next: InlineDataset) => void;
}) {
  const path = typeof inline.config['path'] === 'string' ? inline.config['path'] : '';
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  });
  const latest = useRef(inline);
  useEffect(() => {
    latest.current = inline;
  }, [inline]);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);

  const run = () => {
    if (connectionId === undefined || path === '') return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({ busy: true, error: null });
    sniffDatasetFile({ connectionId, path }, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setState({ busy: false, error: result.error });
          return;
        }
        setState({ busy: false, error: null });
        if (latest.current.config['path'] === path) {
          write(withSniffedFormat(latest.current, result.format));
        }
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        const error = err instanceof Error && err.message !== '' ? err.message : String(err);
        setState({ busy: false, error });
      },
    );
  };

  return (
    <>
      <div className="source-preview-actions">
        <button
          type="button"
          onClick={run}
          disabled={connectionId === undefined || path === '' || state.busy}
        >
          {state.busy ? 'Reading…' : 'Read format from file'}
        </button>
      </div>
      {state.error !== null && <Status className="probe-failed">{state.error}</Status>}
    </>
  );
}
