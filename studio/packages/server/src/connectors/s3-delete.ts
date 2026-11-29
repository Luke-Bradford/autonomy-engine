/**
 * #1404 OR13 S3b — Delete on an `s3` connection (catalogue §4.4), the store
 * counterpart of `fs-delete.ts`: one object, or the objects in a folder whose
 * name matches the wildcard and whose last-modified time is in the window,
 * with Include subfolders. Everything is chosen BEFORE anything is deleted, so
 * the entry cap, a bad window or Fail if nothing matched fail the node with
 * every object still there.
 *
 * What S3 makes different from a file system, refused rather than ignored:
 *  - S3 has no folders, only keys with `/` in them: a folder is gone once its
 *    last object is. So Delete empty folders is refused, and `foldersDeleted`
 *    is always 0. A zero-byte `name/` folder marker is not a file and is kept.
 *  - The session log goes to the run log. A log folder on the store (Write to
 *    Folder) is refused; it is not built for s3 yet.
 *  - A missing path matches nothing, as on `fs`. S3 cannot tell a missing
 *    folder from an empty one, so both are "no object matches".
 *
 * CONFINEMENT. The path becomes a key through `s3ObjectKey`, under the
 * connection's prefix, and a folder's listing is of `<key>/`, so `in` never
 * reaches `in-other/`.
 *
 * THE RESIDUAL. S3 answers a DELETE the same whether or not the object is
 * there, and the delete is not conditional on the object listed: an object
 * replaced between the listing and its delete is deleted, and one removed by
 * someone else in that gap is counted. `fs` re-checks each file's inode first;
 * S3 has no inode to check.
 */
import { SessionLog, type DeleteConfig } from '@autonomy-studio/shared';
import { failed, sessionLogRunEvents } from './activity-events.js';
import { DatasetIoError } from './dataset-io-error.js';
import { byName } from './file-wildcard.js';
import { DEFAULT_MAX_LIST_ENTRIES, modifiedWindow, wildcardMatcher } from './fs-select.js';
import { DELETE_ABORTED } from './fs-delete.js';
import { runPool } from './run-pool.js';
import {
  s3DeleteObject,
  s3ListObjects,
  s3ObjectHead,
  s3ObjectKey,
  type S3ConnectionConfig,
  type S3ListedObject,
  type S3Target,
} from './s3-client.js';
import type { ActivityEvent } from './types.js';

/** A planned object: its key, and its name relative to the path, for the log. */
interface Planned {
  readonly key: string;
  readonly name: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A thrown error as the node's failure: a classified S3 error keeps its kind. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (signal.aborted) return failed('cancelled', DELETE_ABORTED);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failed('permanent', errorText(err));
}

export async function* runS3Delete(
  config: S3ConnectionConfig,
  target: S3Target,
  input: DeleteConfig,
  signal: AbortSignal,
): AsyncGenerator<ActivityEvent> {
  if (config.writable !== true) {
    yield failed(
      'permanent',
      'the connection does not allow writes; turn on Allow writes on that connection',
    );
    return;
  }
  if (input.deleteEmptyFolders) {
    yield failed(
      'permanent',
      'S3 has no folders to remove: a folder is gone once its last object is; turn off Delete empty folders',
    );
    return;
  }
  if (input.logLevel !== 'off' && input.logTo === 'folder') {
    yield failed(
      'permanent',
      'an s3 Delete writes its session log to the run log; a log folder on S3 is not supported yet',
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
  const resolved = s3ObjectKey(config.prefix, named);
  if (!resolved.ok) {
    yield failed('permanent', resolved.error);
    return;
  }
  if (signal.aborted) {
    yield failed('cancelled', DELETE_ABORTED);
    return;
  }

  const folder = input.pathType === 'folder' ? `${resolved.key}/` : null;
  const path = `s3://${target.bucket}/${folder ?? resolved.key}`;
  const counts = { filesDeleted: 0, foldersDeleted: 0 };
  const outputs = () => ({ path, ...counts, logPath: null });
  const log = new SessionLog(input.logLevel);
  const inWindow = (o: S3ListedObject) => window.contains(o.lastModified);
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
      const head = await s3ObjectHead(target, resolved.key, signal);
      const name = resolved.key.slice(resolved.key.lastIndexOf('/') + 1);
      files = head !== null && inWindow(head) ? [{ key: resolved.key, name }] : [];
      if (head === null && input.failIfNothingMatched) {
        yield* finish(failed('permanent', `nothing to delete: '${input.path}' does not exist`));
        return;
      }
    } else {
      const matches = wildcardMatcher(input.wildcard);
      const listed = await s3ListObjects(target, folder, {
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
          : `nothing to delete: no object in '${input.path}' matches`,
      ),
    );
    return;
  }

  reportOutputs = true;
  const deleteOne = async (o: Planned): Promise<void> => {
    await s3DeleteObject(target, o.key, signal);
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
