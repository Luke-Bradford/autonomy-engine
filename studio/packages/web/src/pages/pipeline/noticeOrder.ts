/** A message about the last thing that happened (a save, a paste). */
export interface TransientNotice {
  key: string;
  text: string | null;
  /** The notice's show-count, where the source has one: identical text shown again still advances it. */
  seq?: number;
  /** `status` for a message a keyboard act raised that changes nothing visible. */
  role?: 'status';
  /** #1395 — one in-app link after the text, e.g. "Open run" for a run just started. */
  link?: { to: string; label: string };
}

/** What `newestFirst` compares: the text, plus the show-count where there is one. */
export function stampOf(n: TransientNotice): string | null {
  return n.text === null || n.seq === undefined ? n.text : `${String(n.seq)}|${n.text}`;
}

/**
 * The transient keys newest first. A key moves to the front when its stamp
 * (`stampOf`: its text and show-count) CHANGES to a non-null value; a key whose text clears keeps its place, and the
 * caller drops it from view by its null text. Keys never seen before are
 * appended in the caller's order, so the first render has a defined order.
 */
export function newestFirst(
  prevOrder: readonly string[],
  prevTexts: Readonly<Record<string, string | null>>,
  next: readonly TransientNotice[],
): string[] {
  const changed = next
    .filter((n) => stampOf(n) !== null && stampOf(n) !== prevTexts[n.key])
    .map((n) => n.key);
  const rest = [...prevOrder, ...next.map((n) => n.key)].filter(
    (k, i, all) => !changed.includes(k) && all.indexOf(k) === i,
  );
  return [...changed, ...rest];
}
