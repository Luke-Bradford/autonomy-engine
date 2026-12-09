/**
 * #1404 OR13 — Delete on a remote object store (catalogue §4.4), the store
 * counterpart of `fs-delete.ts`: one object, or the objects in a folder whose
 * name matches the wildcard and whose last-modified time is in the window,
 * with Include subfolders. Everything is chosen BEFORE anything is deleted, so
 * the entry cap, a bad window or Fail if nothing matched fail the node with
 * every object still there. `s3-delete.ts` (S3b) and `azure-blob-delete.ts`
 * (S4c) each supply a {@link RemoteDeleteStore}; the rules are the same.
 *
 * What an object store makes different from a file system, refused rather
 * than ignored:
 *  - A folder is only a name prefix, gone once its last object is. So Delete
 *    empty folders is refused, and `foldersDeleted` is always 0. A zero-byte
 *    `name/` folder marker is not a file and is kept; so is an ADLS Gen2
 *    directory entry, which the Azure listing leaves out.
 *  - The session log goes to the run log. A log folder on the store (Write to
 *    Folder) is refused; it is not built for object stores yet.
 *  - A missing path matches nothing, as on `fs`. A store cannot tell a missing
 *    folder from an empty one, so both are "no object matches".
 *
 * CONFINEMENT. The path becomes a key through `objectKey`, under the
 * connection's prefix, and a folder's listing is of `<key>/`, so `in` never
 * reaches `in-other/`.
 *
 * THE RESIDUAL. The delete is not conditional on the object listed: an object
 * replaced between the listing and its delete is deleted, and one removed by
 * someone else in that gap is counted. `fs` re-checks each file's inode first;
 * a store has no inode to check.
 */
import { SessionLog, type DeleteConfig } from '@autonomy-studio/shared';
import { failed, sessionLogRunEvents } from './activity-events.js';
import { DatasetIoError } from './dataset-io-error.js';
import { byName } from './file-wildcard.js';
import { DEFAULT_MAX_LIST_ENTRIES, modifiedWindow, wildcardMatcher } from './fs-select.js';
import { DELETE_ABORTED } from './fs-delete.js';
import { objectKey } from './remote-object.js';
import { runPool } from './run-pool.js';
import type { ActivityEvent } from './types.js';

/** One stored object: its key, its size in bytes and its last-modified time (epoch ms). */
export interface RemoteListedObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified: number;
}

/** What Delete needs of a store. Each call throws a classified `DatasetIoError`. */
export interface RemoteDeleteStore {
  /** The connection kind, as a refusal names it (`s3`). */
  readonly kind: string;
  /** What one stored object is called (`object`, `blob`). */
  readonly noun: string;
  /** Why Delete empty folders is refused on this store. */
  readonly noFolders: string;
  readonly prefix: string | undefined;
  readonly writable: boolean | undefined;
  /** How a key or folder (`…/`) is named in the outputs and messages. */
  label(key: string): string;
  /** The object at `key`, or `null` when there is none. */
  head(key: string, signal: AbortSignal): Promise<RemoteListedObject | null>;
  /** The objects in `folder` (ending in `/`): directly in it, or at every depth. */
  list(
    folder: string,
    options: {
      readonly recursive: boolean;
      readonly maxEntries: number;
      readonly signal: AbortSignal;
    },
  ): Promise<readonly RemoteListedObject[]>;
  /** Delete the object at `key`. */
  remove(key: string, signal: AbortSignal): Promise<void>;
}

/** A planned object: its key, and its name relative to the path, for the log. */
interface Planned {
  readonly key: string;
  readonly name: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A thrown error as the node's failure: a classified store error keeps its kind. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (signal.aborted) return failed('cancelled', DELETE_ABORTED);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failed('permanent', errorText(err));
}

export async function* runRemoteDelete(
  store: RemoteDeleteStore,
  input: DeleteConfig,
  signal: AbortSignal,
): AsyncGenerator<ActivityEvent> {
  if (store.writable !== true) {
    yield failed(
      'permanent',
      'the connection does not allow writes; turn on Allow writes on that connection',
    );
    return;
  }
  if (input.deleteEmptyFolders) {
    yield failed('permanent', `${store.noFolders}; turn off Delete empty folders`);
    return;
  }
  if (input.logLevel !== 'off' && input.logTo === 'folder') {
    yield failed(
      'permanent',
      `an ${store.kind} Delete writes its session log to the run log; a log folder on the store is not supported yet`,
    );
    return;
  }
  const window = modifiedWindow(input.modifiedStart, input.modifiedEnd);
  if (!window.ok) {
    yield failed('permanent', window.error);
    return;
  }
  // A folder may be named with a trailing slash.
  const named = input.pathType === 'folder' ? input.path.replace(/\/$/, '') : input.path;
  const resolved = objectKey(store.prefix, named);
  if (!resolved.ok) {
    yield failed('permanent', resolved.error);
    return;
  }
  if (signal.aborted) {
    yield failed('cancelled', DELETE_ABORTED);
    return;
  }

  const folder = input.pathType === 'folder' ? `${resolved.key}/` : null;
  const path = store.label(folder ?? resolved.key);
  const counts = { filesDeleted: 0, foldersDeleted: 0 };
  const outputs = () => ({ path, ...counts, logPath: null });
  const log = new SessionLog(input.logLevel);
  const inWindow = (o: RemoteListedObject) => window.contains(o.lastModified);
  let failedItem = '';
  let failedMessage = '';
  let reportOutputs = false;

  /** The run log's lines, then `terminal`; a failure once deleting began reports the outputs so far. */
  function* finish(terminal: ActivityEvent): Generator<ActivityEvent> {
    if (terminal.type === 'failed' && failedItem !== '') {
      log.add('Error', 'FileDelete', failedItem, failedMessage);
    }
    yield* sessionLogRunEvents(log);
    if (terminal.type === 'failed' && reportOutputs) {
      for (const [name, value] of Object.entries(outputs())) yield { type: 'output', name, value };
    }
    yield terminal;
  }

  let files: Planned[];
  try {
    if (folder === null) {
      const head = await store.head(resolved.key, signal);
      const name = resolved.key.slice(resolved.key.lastIndexOf('/') + 1);
      files = head !== null && inWindow(head) ? [{ key: resolved.key, name }] : [];
      if (head === null && input.failIfNothingMatched) {
        yield* finish(failed('permanent', `nothing to delete: '${input.path}' does not exist`));
        return;
      }
    } else {
      const matches = wildcardMatcher(input.wildcard);
      const listed = await store.list(folder, {
        recursive: input.recursive,
        maxEntries: DEFAULT_MAX_LIST_ENTRIES,
        signal,
      });
      files = listed
        .map((o) => ({ ...o, name: o.key.slice(folder.length) }))
        // A folder marker (`name/`) is not a file.
        .filter((o) => !o.key.endsWith('/'))
        .filter((o) => matches(o.name.slice(o.name.lastIndexOf('/') + 1)) && inWindow(o))
        .map((o) => ({ key: o.key, name: o.name }))
        .sort((a, b) => byName(a.name, b.name));
    }
  } catch (err) {
    yield* finish(failFrom(err, signal));
    return;
  }
  if (files.length === 0 && input.failIfNothingMatched) {
    yield* finish(
      failed(
        'permanent',
        input.pathType === 'file'
          ? `nothing to delete: '${input.path}' was last modified outside the window`
          : `nothing to delete: no ${store.noun} in '${input.path}' matches`,
      ),
    );
    return;
  }

  reportOutputs = true;
  const deleteOne = async (o: Planned): Promise<void> => {
    await store.remove(o.key, signal);
    counts.filesDeleted += 1;
    log.add('Info', 'FileDelete', o.name, 'deleted');
  };
  const width = Math.min(input.maxConcurrentConnections, Math.max(files.length, 1));
  const failure = await runPool(files, width, deleteOne, () => signal.aborted);
  if (failure !== undefined) {
    failedItem = failure.item.name;
    failedMessage = errorText(failure.err);
    yield* finish(failFrom(failure.err, signal));
    return;
  }
  if (signal.aborted) {
    yield* finish(failed('cancelled', DELETE_ABORTED));
    return;
  }
  yield* finish({ type: 'succeeded', outputs: outputs() });
}
