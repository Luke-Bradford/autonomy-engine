import { DatasetIoError } from './dataset-io-error.js';

/**
 * #1404 OR13 S2 — a dataset path whose FILE NAME is a wildcard
 * (`in/2026/*.csv`): every file in that one folder the name matches, read in
 * name order as one source. `fs` and `s3` read it the same way.
 *
 * Only the last segment may hold `*` or `?`. A wildcard folder would mean a
 * walk of the store, with no bound on what it visits; ADF's `wildcardFolderPath`
 * is a later question. Subfolders are never read. The name is matched by
 * `fs-select.ts`'s `wildcardMatcher`, as Copy · Files as-is matches one.
 *
 * A partition path needs nothing here: a node binds the dataset's `path` with
 * `${}` (`formatDateTime(params.windowStart, 'yyyy/MM/dd')`), and the executor
 * resolves it before the adapter sees it.
 */

export interface WildcardPath {
  /** Everything before the last `/`, `''` when there is none. */
  readonly folder: string;
  /** The last segment, holding at least one `*` or `?`. */
  readonly pattern: string;
}

const WILDCARD = /[*?]/;

/**
 * The folder and name pattern of `path`, or `null` for a path that names one
 * file. A wildcard anywhere but the file name is refused, `permanent`.
 */
export function wildcardPathOf(path: string): WildcardPath | null {
  const cut = path.lastIndexOf('/');
  const folder = cut === -1 ? '' : path.slice(0, cut);
  const pattern = path.slice(cut + 1);
  if (WILDCARD.test(folder)) {
    throw new DatasetIoError(
      'permanent',
      `the path '${path}' has a wildcard in a folder name — only the file name may hold a wildcard`,
    );
  }
  return WILDCARD.test(pattern) ? { folder, pattern } : null;
}

/** The refusal for a wildcard nothing matched: a copy of zero files is not a success. */
export function noWildcardMatch(folderLabel: string, pattern: string): DatasetIoError {
  return new DatasetIoError('permanent', `no file matches '${pattern}' in '${folderLabel}'`);
}

/** Name order, by UTF-16 code unit: the same on every host, unlike `localeCompare`. */
export function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
