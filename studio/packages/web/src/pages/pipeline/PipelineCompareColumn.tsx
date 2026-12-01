import { useMemo } from 'react';
import { DismissRegular } from '@fluentui/react-icons';
import type { PipelineVersion } from '@autonomy-studio/shared';
import { versionCodeText } from './pipelineCode';
import { PipelineCodeDiff } from './PipelineCodeDiff';
import type { VersionDocLoad } from './useVersionDocs';
import { VersionDocPending } from './VersionDocPending';

/**
 * #1573 OR38 S2 — the version history's "Compare with…": two saved versions
 * as JSON, side by side, the older on the left. A column beside the editor,
 * like the history it was asked from. It reads stored versions only, so it is
 * open to a preview as much as to the editor.
 */
export function PipelineCompareColumn({
  older,
  newer,
  onRetry,
  onClose,
}: {
  /** #1410 OR19 — each side's doc, read when the comparison opens. */
  older: { version: number; load: VersionDocLoad };
  newer: { version: number; load: VersionDocLoad };
  onRetry: (version: number) => void;
  onClose: () => void;
}) {
  const title = `v${String(older.version)} and v${String(newer.version)}`;
  const pending = [older, newer].find((side) => side.load.status !== 'ready');
  return (
    <section
      className="version-history pipeline-code"
      data-testid="pipeline-compare"
      aria-labelledby="pipeline-compare-heading"
    >
      <div className="version-history__header">
        <h2 id="pipeline-compare-heading">Compare {title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close comparison"
          title="Close comparison"
          onClick={onClose}
        >
          <DismissRegular aria-hidden="true" />
        </button>
      </div>
      {older.load.status === 'ready' && newer.load.status === 'ready' ? (
        <CompareDiff older={older.load.doc} newer={newer.load.doc} />
      ) : (
        pending !== undefined &&
        pending.load.status !== 'ready' && (
          <VersionDocPending
            version={pending.version}
            load={pending.load}
            onRetry={() => onRetry(pending.version)}
          />
        )
      )}
    </section>
  );
}

function CompareDiff({ older, newer }: { older: PipelineVersion; newer: PipelineVersion }) {
  const before = useMemo(() => versionCodeText(older), [older]);
  const after = useMemo(() => versionCodeText(newer), [newer]);
  return (
    <PipelineCodeDiff
      before={{ label: `v${String(older.version)}`, text: before }}
      after={{ label: `v${String(newer.version)}`, text: after }}
    />
  );
}
