import type { VersionDocLoad } from './useVersionDocs';

/**
 * #1410 OR19 — what stands in for a version's doc while it is read, or after
 * the read failed: the version list is summaries, so opening a version reads
 * its doc first. The same words as the run drawer's own versions read.
 */
export function VersionDocPending({
  version,
  load,
  onRetry,
}: {
  version: number;
  load: Exclude<VersionDocLoad, { status: 'ready' }>;
  onRetry: () => void;
}) {
  if (load.status === 'loading') {
    return <p className="page-hint">{`Loading v${String(version)}…`}</p>;
  }
  return (
    <>
      <p className="form-error" role="alert">
        {`Could not read v${String(version)}: ${load.message}`}
      </p>
      <button type="button" onClick={onRetry}>
        Retry
      </button>
    </>
  );
}
