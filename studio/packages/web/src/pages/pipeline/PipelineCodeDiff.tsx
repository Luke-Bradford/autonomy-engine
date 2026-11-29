import { useMemo } from 'react';
import {
  codeDiffCounts,
  diffCodeLines,
  foldCodeDiff,
  type CodeDiffRow,
} from '@autonomy-studio/shared';

/** Unchanged lines kept beside each change; the rest of a run is folded. */
const CONTEXT_LINES = 3;

/** One side of a comparison: what it is called, and its Code view text. */
export interface CodeDiffSide {
  label: string;
  text: string;
}

function lines(n: number): string {
  return `${String(n)} line${n === 1 ? '' : 's'}`;
}

/** What the two sides' difference comes to, in one sentence. */
function codeDiffSummary(rows: readonly CodeDiffRow[]): string {
  const { removed, added } = codeDiffCounts(rows);
  if (removed === 0 && added === 0) return 'No changes: the two are the same document.';
  return `${lines(removed)} removed, ${lines(added)} added.`;
}

/** A cell's hidden word, so a screen reader hears what the colour shows. */
const SPOKEN = { removed: 'Removed: ', added: 'Added: ' } as const;

function Side({
  line,
  text,
  mark,
}: {
  line: number | undefined;
  text: string | undefined;
  mark: 'removed' | 'added' | undefined;
}) {
  return (
    <>
      <td className="code-diff__num">{line}</td>
      <td className="code-diff__text" data-mark={mark}>
        {mark !== undefined && <span className="visually-hidden">{SPOKEN[mark]}</span>}
        {text}
      </td>
    </>
  );
}

/**
 * #1573 OR38 S2 — two Code view texts side by side, line by line: the left
 * as it was, the right as it is. A changed line sits opposite the line it
 * replaced; long unchanged runs fold to a count. Used by the Code view's
 * "Changes since vN" and the version history's "Compare with…".
 *
 * A table, so each line's number and text are read in their row, and both
 * sides' headings name what they hold. It scrolls inside a focusable region,
 * so it can be scrolled from the keyboard.
 */
export function PipelineCodeDiff({ before, after }: { before: CodeDiffSide; after: CodeDiffSide }) {
  const rows = useMemo(() => diffCodeLines(before.text, after.text), [before.text, after.text]);
  const shown = useMemo(() => foldCodeDiff(rows, CONTEXT_LINES), [rows]);
  const caption = `${before.label} compared with ${after.label}`;
  return (
    <>
      <p className="pipeline-code__summary" data-testid="code-diff-summary">
        {codeDiffSummary(rows)}
      </p>
      <div
        className="code-diff"
        role="region"
        aria-label={caption}
        // A region that scrolls must take focus, or the keyboard cannot scroll
        // it (axe: scrollable-region-focusable).
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
      >
        <table>
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col" colSpan={2}>
                {before.label}
              </th>
              <th scope="col" colSpan={2}>
                {after.label}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => {
              if (row.kind === 'fold') {
                return (
                  <tr key={i} data-kind="fold">
                    <td colSpan={4} className="code-diff__fold">
                      {lines(row.count)} unchanged
                    </td>
                  </tr>
                );
              }
              const left = row.kind === 'added' ? undefined : row.left;
              const right = row.kind === 'removed' ? undefined : row.right;
              const changed = row.kind !== 'same';
              return (
                <tr key={i} data-kind={row.kind}>
                  <Side
                    line={left?.line}
                    text={left?.text}
                    mark={changed && left !== undefined ? 'removed' : undefined}
                  />
                  <Side
                    line={right?.line}
                    text={right?.text}
                    mark={changed && right !== undefined ? 'added' : undefined}
                  />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
