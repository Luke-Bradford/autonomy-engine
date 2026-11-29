import { useMemo } from 'react';
import { DismissRegular } from '@fluentui/react-icons';
import type { PipelineVersion } from '@autonomy-studio/shared';
import { versionCodeText } from './pipelineCode';
import { PipelineCodeDiff } from './PipelineCodeDiff';

/**
 * #1573 OR38 S2 — the version history's "Compare with…": two saved versions
 * as JSON, side by side, the older on the left. A column beside the editor,
 * like the history it was asked from. It reads stored versions only, so it is
 * open to a preview as much as to the editor.
 */
export function PipelineCompareColumn({
  older,
  newer,
  onClose,
}: {
  older: PipelineVersion;
  newer: PipelineVersion;
  onClose: () => void;
}) {
  const before = useMemo(() => versionCodeText(older), [older]);
  const after = useMemo(() => versionCodeText(newer), [newer]);
  const title = `v${String(older.version)} and v${String(newer.version)}`;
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
      <PipelineCodeDiff
        before={{ label: `v${String(older.version)}`, text: before }}
        after={{ label: `v${String(newer.version)}`, text: after }}
      />
    </section>
  );
}
