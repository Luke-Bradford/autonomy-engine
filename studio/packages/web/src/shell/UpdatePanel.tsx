import { useState } from 'react';
import type { UpdateProgress, UpdateStatus } from '@autonomy-studio/shared';
import { applyUpdate, rollbackUpdate } from '../api/version';
import { messageOf } from '../api/client';
import { Status } from './announcer';

const RELEASES_URL = 'https://github.com/Luke-Bradford/autonomy-engine/releases/latest';

/** A success older than this is history, not news — the banner stops announcing it. */
const RECENT_SUCCESS_MS = 60 * 60 * 1000;

export interface UpdatePanelProps {
  status: UpdateStatus | null;
  progress: UpdateProgress | null;
  /** Called after a request is handed over, so the owner re-reads progress. */
  onChanged: () => void;
}

/**
 * The update banner's content: what is available, what is running, what failed.
 *
 * One component owns all four states because they are one story told in order —
 * available, running, finished — and a reader should never see two of them at
 * once. Applying and rolling back are requests, not operations: the server hands
 * them to the updater agent and answers at once, so every button here ends in
 * `onChanged` and the owner polls for what happened.
 */
export function UpdatePanel({
  status,
  progress,
  onChanged,
}: UpdatePanelProps): React.JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read once: render must be pure. A success that lands after mount has a
  // finishedAt later than this, so it still counts as recent.
  const [mountedAt] = useState(() => Date.now());

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const rollbackButton = (
    <button type="button" disabled={busy} onClick={() => void run(rollbackUpdate)}>
      Roll back
    </button>
  );
  const failure =
    error === null ? null : (
      <div role="alert" className="update-banner__error">
        {error}
      </div>
    );

  if (progress?.phase === 'pending') {
    const target = progress.request?.to?.version;
    return (
      <Status as="div" className="update-banner">
        {target === undefined ? 'Rolling back to the previous version' : `Updating to ${target}`}…
        Studio restarts itself; this page reconnects when it is back.
      </Status>
    );
  }

  if (progress?.phase === 'failed' && progress.result !== null) {
    return (
      <div className="update-banner">
        <div role="alert">
          The {progress.result.action === 'rollback' ? 'rollback' : 'update'} did not complete:{' '}
          {progress.result.message ?? 'no reason was recorded'}
        </div>
        {progress.rollbackAvailable && !progress.result.rolledBack ? rollbackButton : null}
        {failure}
      </div>
    );
  }

  if (
    progress?.phase === 'succeeded' &&
    progress.result !== null &&
    mountedAt - Date.parse(progress.result.finishedAt) < RECENT_SUCCESS_MS
  ) {
    return (
      <div className="update-banner">
        <Status as="span">
          Updated to{' '}
          <strong>{progress.result.to ?? status?.current.version ?? 'the new version'}</strong>.
        </Status>{' '}
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>{' '}
        {progress.rollbackAvailable ? rollbackButton : null}
        {failure}
      </div>
    );
  }

  if (!status?.updateAvailable || status.latest === null) return null;
  const latest = status.latest;
  return (
    <div className="update-banner">
      <Status as="span">
        Version <strong>{latest.version}</strong> is available (running {status.current.version}).
      </Status>{' '}
      {progress?.managed === true ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => applyUpdate(latest.version))}
        >
          Update now
        </button>
      ) : null}{' '}
      <a href={RELEASES_URL} target="_blank" rel="noreferrer">
        Release notes
      </a>
      {status.notes !== null && status.notes.trim() !== '' ? (
        <details className="update-banner__notes">
          <summary>What changed</summary>
          <pre>{status.notes}</pre>
        </details>
      ) : null}
      {failure}
    </div>
  );
}
