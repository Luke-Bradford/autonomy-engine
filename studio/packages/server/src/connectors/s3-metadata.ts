/**
 * #1404 OR13 S3c — Get metadata on an `s3` connection (catalogue §4.3), the
 * store counterpart of `fs-metadata.ts`: the same fields, the same Wait until,
 * the same child items, in the same words, so a node reads the same way
 * whichever file store it is bound to.
 *
 * What S3 makes different from a file system:
 *  - S3 has no folders, only keys with `/` in them. A path names an object
 *    when one is at its key; otherwise a folder when any key starts with
 *    `<key>/` (a zero-byte `name/` folder marker counts). A path ending in `/`
 *    is a folder only. An empty folder with no marker does not exist.
 *  - Created is always null: S3 keeps no creation time. A folder has no size
 *    and no last-modified time, so both are null for it, and for a folder in
 *    Child items.
 *  - Content MD5 is computed from the object's bytes, as on `fs`, not taken
 *    from the ETag, which is not an MD5 for a multipart upload.
 *  - It is not empty holds for a folder that exists, since one exists only
 *    while it holds a key.
 *
 * CONFINEMENT. The path becomes a key through `s3ObjectKey`, under the
 * connection's prefix, before any request; a folder is listed as `<key>/`, so
 * `in` never reaches `in-other/`.
 */
import { createHash } from 'node:crypto';
import {
  GET_METADATA_FIELD_TITLES,
  emptyGetMetadataFields,
  type GetMetadataConfig,
  type GetMetadataField,
} from '@autonomy-studio/shared';
import { failed, notYet } from './activity-events.js';
import { DatasetIoError } from './dataset-io-error.js';
import { byTreeOrder, isEvent, type ChildItem, type FileColumnsReader } from './fs-metadata.js';
import { DEFAULT_MAX_LIST_ENTRIES, modifiedWindow, wildcardMatcher } from './fs-select.js';
import {
  s3FolderHasEntry,
  s3ListEntries,
  s3ObjectBytes,
  s3ObjectHead,
  s3ObjectKey,
  type S3ConnectionConfig,
  type S3ListedObject,
  type S3Target,
} from './s3-client.js';
import type { ActivityEvent } from './types.js';

const ABORTED = 'file activity aborted';

type Item =
  | { readonly type: 'file'; readonly key: string; readonly head: S3ListedObject }
  | { readonly type: 'directory'; readonly key: string };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A thrown error as the node's failure: a classified S3 error keeps its kind. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (signal.aborted) return failed('cancelled', ABORTED);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failed('permanent', errorText(err));
}

const isoOf = (ms: number): string | null =>
  Number.isFinite(ms) ? new Date(ms).toISOString() : null;

/** The object at `key`, else the folder `key/`, else `null`. */
async function locate(
  target: S3Target,
  key: string,
  folderOnly: boolean,
  signal: AbortSignal,
): Promise<Item | null> {
  if (!folderOnly) {
    const head = await s3ObjectHead(target, key, signal);
    if (head !== null) return { type: 'file', key, head };
  }
  return (await s3FolderHasEntry(target, `${key}/`, signal)) ? { type: 'directory', key } : null;
}

async function md5Of(target: S3Target, key: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('md5');
  for await (const chunk of s3ObjectBytes(target, key, signal)) hash.update(chunk);
  return hash.digest('base64');
}

/**
 * A folder's child items: objects and subfolders directly in it, or with
 * Include subfolders at every depth, each subfolder derived from the keys below
 * it (and from a folder marker). Named, filtered and ordered as on `fs`.
 */
async function childItemsOf(
  target: S3Target,
  folder: string,
  input: GetMetadataConfig,
  signal: AbortSignal,
): Promise<ChildItem[] | ActivityEvent> {
  const window = modifiedWindow(input.modifiedStart, input.modifiedEnd);
  if (!window.ok) return failed('permanent', window.error);
  const timed = input.modifiedStart !== undefined || input.modifiedEnd !== undefined;
  const matches = wildcardMatcher(input.childFilter);
  const listed = await s3ListEntries(target, folder, {
    recursive: input.recursive,
    maxEntries: DEFAULT_MAX_LIST_ENTRIES,
    signal,
  });
  const folders = new Set(listed.folders.map((f) => f.slice(folder.length, -1)));
  const files: S3ListedObject[] = [];
  for (const o of listed.objects) {
    const name = o.key.slice(folder.length);
    // The folder's own marker is the folder, not a child of it.
    if (name === '') continue;
    if (name.endsWith('/')) folders.add(name.slice(0, -1));
    else files.push(o);
    if (input.recursive) {
      // Every folder above the key, below the listed one.
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join('/'));
    }
  }
  folders.delete('');
  const base = (name: string) => name.slice(name.lastIndexOf('/') + 1);
  const items: ChildItem[] = [];
  if (input.childType !== 'files' && !timed) {
    for (const name of folders) {
      if (matches(base(name)))
        items.push({ name, type: 'directory', size: null, lastModified: null });
    }
  }
  if (input.childType !== 'folders') {
    for (const o of files) {
      const name = o.key.slice(folder.length);
      if (!matches(base(name))) continue;
      // ADF: with a modified window set, child items hold files only.
      if (timed && !window.contains(o.lastModified)) continue;
      items.push({ name, type: 'file', size: o.size, lastModified: isoOf(o.lastModified) });
    }
  }
  return items.sort(byTreeOrder);
}

/** The Wait until condition on an item that exists: `null` when it holds. */
function waitUntilUnmet(
  input: GetMetadataConfig & { readonly path: string },
  item: Item,
): ActivityEvent | null {
  switch (input.waitUntil) {
    case 'exists':
    case 'off':
      return null;
    case 'nonEmpty':
      // A folder exists on S3 only while a key is in it.
      if (item.type === 'directory' || item.head.size > 0) return null;
      return notYet(input, `'${input.path}' is empty`);
    case 'minimumSize': {
      if (item.type !== 'file') {
        return failed(
          'permanent',
          `It is at least N bytes needs a file, and '${input.path}' is a ${item.type}`,
        );
      }
      const min = input.minimumSize ?? 1;
      return item.head.size >= min
        ? null
        : notYet(input, `'${input.path}' is ${item.head.size} bytes, waiting for ${min}`);
    }
  }
}

export async function doS3GetMetadata(
  config: S3ConnectionConfig,
  target: S3Target,
  // The dispatch arm has refused a missing path; on a dataset it is the dataset's.
  input: GetMetadataConfig & { readonly path: string },
  signal: AbortSignal,
  // Given only for a delimited dataset, the one source of its columns.
  readColumns?: FileColumnsReader,
): Promise<ActivityEvent> {
  const ticked = new Set<GetMetadataField>(input.fieldList);
  const waiting = input.waitUntil !== 'off';
  const answersMissing = ticked.has('exists') || waiting;
  const readsColumns = ticked.has('structure') || ticked.has('columnCount');

  const folderOnly = input.path.endsWith('/');
  const resolved = s3ObjectKey(config.prefix, folderOnly ? input.path.slice(0, -1) : input.path);
  if (!resolved.ok) return failed('permanent', resolved.error);
  if (signal.aborted) return failed('cancelled', ABORTED);
  const key = resolved.key;

  let item: Item | null;
  try {
    item = await locate(target, key, folderOnly, signal);
  } catch (err) {
    return failFrom(err, signal);
  }
  if (item === null) {
    if (waiting) return notYet(input, `'${input.path}' does not exist yet`);
    if (answersMissing) {
      return {
        type: 'succeeded',
        outputs: {
          path: `s3://${target.bucket}/${key}`,
          ...emptyGetMetadataFields(),
          exists: false,
        },
      };
    }
    return failed('permanent', `'${input.path}' does not exist`);
  }
  const path = `s3://${target.bucket}/${key}${item.type === 'directory' ? '/' : ''}`;

  if (waiting) {
    const unmet = waitUntilUnmet(input, item);
    if (unmet !== null) return unmet;
  }
  // Checked before anything slow (Content MD5), in `fs-metadata.ts`'s words.
  if (ticked.has('childItems') && item.type !== 'directory') {
    return failed('permanent', `Child items needs a folder, and '${input.path}' is a ${item.type}`);
  }
  if (readsColumns && item.type !== 'file') {
    const named = input.fieldList
      .filter((f) => f === 'structure' || f === 'columnCount')
      .map((f) => GET_METADATA_FIELD_TITLES[f]);
    const verb = named.length === 1 ? 'needs' : 'need';
    return failed(
      'permanent',
      `${named.join(' and ')} ${verb} a file, and '${input.path}' is a ${item.type}`,
    );
  }

  const fields = emptyGetMetadataFields();
  if (ticked.has('exists')) fields.exists = true;
  if (ticked.has('itemName')) fields.itemName = key.slice(key.lastIndexOf('/') + 1);
  if (ticked.has('itemType')) fields.itemType = item.type;
  if (item.type === 'file') {
    if (ticked.has('size')) fields.size = item.head.size;
    if (ticked.has('lastModified')) fields.lastModified = isoOf(item.head.lastModified);
  }
  try {
    if (ticked.has('contentMD5') && item.type === 'file') {
      fields.contentMD5 = await md5Of(target, key, signal);
    }
    if (ticked.has('childItems')) {
      const items = await childItemsOf(target, `${key}/`, input, signal);
      if (isEvent(items)) return items;
      fields.childItems = items;
    }
    if (readsColumns) {
      if (readColumns === undefined) {
        return failed(
          'permanent',
          'Structure, Column count read a delimited dataset chosen on Source, not a path',
        );
      }
      const columns = await readColumns();
      if (ticked.has('structure')) {
        fields.structure = columns.map(({ name, type }) => ({ name, type }));
      }
      if (ticked.has('columnCount')) fields.columnCount = columns.length;
    }
  } catch (err) {
    return failFrom(err, signal);
  }
  return { type: 'succeeded', outputs: { path, ...fields } };
}
