import { useCallback, useEffect, useState } from 'react';
import type { UpdateProgress, UpdateStatus } from '@autonomy-studio/shared';
import { getUpdateProgress, getUpdateStatus } from '../api/version';
import { UpdatePanel } from './UpdatePanel';

/** How often progress is re-read while an update runs. */
export const UPDATE_POLL_MS = 2000;

/**
 * Announces a newer release and drives applying it.
 *
 * Owns the reads (what is out, what the updater is doing) and hands them to
 * `UpdatePanel`. While an update is pending it polls progress; the server
 * restarts mid-update, so a failed poll is expected and simply tried again —
 * giving up on the first refused connection would strand the page on
 * "updating" for an update that finished.
 *
 * `role="status"` rather than `alert` for the available/running states: they are
 * informational, and `alert` interrupts a screen reader for something that can
 * wait. Only a failure is an alert, inside the panel.
 */
export function UpdateBanner(): React.JSX.Element | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);

  const readStatus = useCallback((signal?: AbortSignal) => {
    getUpdateStatus(signal)
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);
  const readProgress = useCallback((signal?: AbortSignal) => {
    // Keeps the last good answer on a failed read: during a restart the old
    // answer ("pending") is more truthful than none.
    getUpdateProgress(signal)
      .then(setProgress)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    readStatus(controller.signal);
    readProgress(controller.signal);
    return () => controller.abort();
  }, [readStatus, readProgress]);

  const pending = progress?.phase === 'pending';
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => {
      readProgress();
    }, UPDATE_POLL_MS);
    return () => clearInterval(timer);
  }, [pending, readProgress]);

  // A finished update changes what is running, so the comparison is re-read.
  const phase = progress?.phase;
  useEffect(() => {
    if (phase === 'succeeded' || phase === 'failed') readStatus();
  }, [phase, readStatus]);

  return <UpdatePanel status={status} progress={progress} onChanged={() => readProgress()} />;
}
