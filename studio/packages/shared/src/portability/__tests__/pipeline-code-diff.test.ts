import { describe, expect, it } from 'vitest';
import { diffCodeLines, foldCodeDiff, type CodeDiffRow } from '../pipeline-code-diff.js';

const text = (...lines: string[]) => `${lines.join('\n')}\n`;

/** A row as `-old|+new`, `=same`, so a whole diff reads as one array. */
function spell(rows: readonly CodeDiffRow[]): string[] {
  return rows.map((r) => {
    if (r.kind === 'fold') return `…${String(r.count)}`;
    if (r.kind === 'same') return `=${r.left.text}`;
    if (r.kind === 'removed') return `-${r.left.text}`;
    if (r.kind === 'added') return `+${r.right.text}`;
    return `-${r.left.text}|+${r.right.text}`;
  });
}

describe('diffCodeLines (#1573 S2)', () => {
  it('reports two equal texts as all unchanged, with both line numbers', () => {
    const rows = diffCodeLines(text('a', 'b'), text('a', 'b'));
    expect(spell(rows)).toEqual(['=a', '=b']);
    expect(rows[1]).toEqual({
      kind: 'same',
      left: { line: 2, text: 'b' },
      right: { line: 2, text: 'b' },
    });
  });

  it('pairs a run of removed lines with the run added in its place, side by side', () => {
    const rows = diffCodeLines(text('a', 'b', 'c', 'd'), text('a', 'x', 'y', 'z', 'd'));
    expect(spell(rows)).toEqual(['=a', '-b|+x', '-c|+y', '+z', '=d']);
    expect(rows[1]).toEqual({
      kind: 'changed',
      left: { line: 2, text: 'b' },
      right: { line: 2, text: 'x' },
    });
    expect(rows[3]).toEqual({ kind: 'added', right: { line: 4, text: 'z' } });
  });

  it('finds the longest common run, not just the shared ends', () => {
    expect(spell(diffCodeLines(text('a', 'k', 'b'), text('x', 'k', 'y')))).toEqual([
      '-a|+x',
      '=k',
      '-b|+y',
    ]);
    expect(spell(diffCodeLines(text('k', 'a', 'b', 'k'), text('a', 'b')))).toEqual([
      '-k',
      '=a',
      '=b',
      '-k',
    ]);
    expect(spell(diffCodeLines(text('a', 'b', 'c'), text('c')))).toEqual(['-a', '-b', '=c']);
  });

  it('diffs an empty side as wholly added or removed', () => {
    expect(spell(diffCodeLines('', text('a')))).toEqual(['+a']);
    expect(spell(diffCodeLines(text('a'), ''))).toEqual(['-a']);
  });

  it('still answers, correctly if not minimally, past the size it searches in full', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `l${String(i)}`);
    const after = before.map((l, i) => (i % 2 === 0 ? `${l}!` : l));
    const rows = diffCodeLines(text(...before), text(...after));
    // Every line of each side is shown once, in order.
    expect(rows.flatMap((r) => ('left' in r && r.left ? [r.left.text] : []))).toEqual(before);
    expect(rows.flatMap((r) => ('right' in r && r.right ? [r.right.text] : []))).toEqual(after);
  });
});

describe('foldCodeDiff (#1573 S2)', () => {
  it('folds an unchanged run away from a change, keeping the context next to it', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `l${String(i + 1)}`);
    const after = [...lines];
    after[5] = 'six';
    const rows = foldCodeDiff(diffCodeLines(text(...lines), text(...after)), 2);
    expect(spell(rows)).toEqual(['…3', '=l4', '=l5', '-l6|+six', '=l7', '=l8', '…4']);
  });

  it('does not fold a run no longer than the fold row would be', () => {
    const rows = foldCodeDiff(diffCodeLines(text('a', 'b', 'c'), text('a', 'B', 'c')), 0);
    expect(spell(rows)).toEqual(['=a', '-b|+B', '=c']);
  });

  it('folds two equal texts to nothing but one fold', () => {
    expect(spell(foldCodeDiff(diffCodeLines(text('a', 'b', 'c'), text('a', 'b', 'c')), 3))).toEqual(
      ['…3'],
    );
  });
});
