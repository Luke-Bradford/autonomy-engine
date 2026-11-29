/**
 * #1573 OR38 S2 — a side-by-side line diff of two Code view texts: "Changes
 * since vN" (the draft against the version it is based on) and the version
 * history's "Compare with…" (one version against another).
 *
 * Line-level, as the Code view prints the document one value per line: a
 * changed value is a changed line. The two sides are the same printer's
 * output (`pipelineCodeText`), so a line differs only where the document does.
 */

/** One line of one side: its 1-based number there, and its text. */
export interface CodeDiffLine {
  line: number;
  text: string;
}

/**
 * One row of the side-by-side view. `changed` pairs a line removed from the
 * left with the line added in its place on the right; a run that removes more
 * lines than it adds (or the reverse) leaves the rest as `removed` or `added`.
 * `fold` stands for `count` unchanged lines left out (`foldCodeDiff`).
 */
export type CodeDiffRow =
  | { kind: 'same'; left: CodeDiffLine; right: CodeDiffLine }
  | { kind: 'changed'; left: CodeDiffLine; right: CodeDiffLine }
  | { kind: 'removed'; left: CodeDiffLine }
  | { kind: 'added'; right: CodeDiffLine }
  | { kind: 'fold'; count: number };

/**
 * The largest middle (lines × lines, after the shared start and end are set
 * aside) searched for its longest common run. Past it, the middle is shown as
 * wholly removed and added: still every line of both sides, in order, only not
 * the fewest changes. A pipeline's edits sit between long shared runs, so the
 * middle is small in practice; the cap keeps a pasted-over document from
 * stalling the page.
 */
const MAX_SEARCH = 4_000_000;

function linesOf(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  // The printer ends the text with a newline; it opens no line of its own.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Op = 'same' | 'removed' | 'added';

/** The longest-common-subsequence edit script of `a` into `b`. */
function editScript(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_SEARCH) {
    return [...Array<Op>(n).fill('removed'), ...Array<Op>(m).fill('added')];
  }
  // dp[i][j]: the common run of a[i..] and b[j..]. At most min(n, m) lines,
  // which the cap holds under 2^16.
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? (dp[(i + 1) * width + j + 1] as number) + 1
          : Math.max(dp[(i + 1) * width + j] as number, dp[i * width + j + 1] as number);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push('same');
      i++;
      j++;
    } else if ((dp[(i + 1) * width + j] as number) >= (dp[i * width + j + 1] as number)) {
      ops.push('removed');
      i++;
    } else {
      ops.push('added');
      j++;
    }
  }
  while (i++ < n) ops.push('removed');
  while (j++ < m) ops.push('added');
  return ops;
}

/** Every line of both texts, as side-by-side rows, in order. */
export function diffCodeLines(before: string, after: string): CodeDiffRow[] {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end++;
  }
  const ops: Op[] = [
    ...Array<Op>(start).fill('same'),
    ...editScript(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...Array<Op>(end).fill('same'),
  ];

  const rows: CodeDiffRow[] = [];
  let i = 0;
  let j = 0;
  let removed: CodeDiffLine[] = [];
  let added: CodeDiffLine[] = [];
  const flush = () => {
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      rows.push({ kind: 'changed', left: removed[k]!, right: added[k]! });
    }
    for (const left of removed.slice(paired)) rows.push({ kind: 'removed', left });
    for (const right of added.slice(paired)) rows.push({ kind: 'added', right });
    removed = [];
    added = [];
  };
  for (const op of ops) {
    if (op === 'same') {
      flush();
      rows.push({
        kind: 'same',
        left: { line: i + 1, text: a[i]! },
        right: { line: j + 1, text: b[j]! },
      });
      i++;
      j++;
    } else if (op === 'removed') {
      removed.push({ line: i + 1, text: a[i]! });
      i++;
    } else {
      added.push({ line: j + 1, text: b[j]! });
      j++;
    }
  }
  flush();
  return rows;
}

/**
 * The rows with each long unchanged run folded to one `fold` row, keeping
 * `context` unchanged lines beside every change. A run is folded only where
 * that hides two lines or more: a fold row standing for one line saves none.
 */
export function foldCodeDiff(rows: readonly CodeDiffRow[], context: number): CodeDiffRow[] {
  const out: CodeDiffRow[] = [];
  let k = 0;
  while (k < rows.length) {
    if (rows[k]!.kind !== 'same') {
      out.push(rows[k]!);
      k++;
      continue;
    }
    let runEnd = k;
    while (runEnd < rows.length && rows[runEnd]!.kind === 'same') runEnd++;
    const keepBefore = k === 0 ? 0 : context;
    const keepAfter = runEnd === rows.length ? 0 : context;
    const hidden = runEnd - k - keepBefore - keepAfter;
    if (hidden >= 2) {
      out.push(...rows.slice(k, k + keepBefore));
      out.push({ kind: 'fold', count: hidden });
      out.push(...rows.slice(runEnd - keepAfter, runEnd));
    } else {
      out.push(...rows.slice(k, runEnd));
    }
    k = runEnd;
  }
  return out;
}

/** How many lines each side changed: what a diff's heading says. */
export function codeDiffCounts(rows: readonly CodeDiffRow[]): {
  removed: number;
  added: number;
} {
  let removed = 0;
  let added = 0;
  for (const r of rows) {
    if (r.kind === 'changed' || r.kind === 'removed') removed++;
    if (r.kind === 'changed' || r.kind === 'added') added++;
  }
  return { removed, added };
}
