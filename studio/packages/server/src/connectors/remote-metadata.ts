/**
 * #1404 OR13 — Get metadata on a remote object store (catalogue §4.3), the
 * store counterpart of `fs-metadata.ts`: the same fields, the same Wait until,
 * the same child items, in the same words, so a node reads the same way
 * whichever file store it is bound to. `s3-metadata.ts` (S3c) and
 * `azure-blob-metadata.ts` (S4d) each supply a {@link RemoteMetadataStore};
 * the rules are the same.
 *
 * What an object store makes different from a file system:
 *  - A folder is a name prefix, not a thing. A path names an object when one
 *    is at its key; otherwise a folder when any key starts with `<key>/` (a
 *    zero-byte `name/` folder marker counts), or when the store keeps a
 *    folder entry at the key itself (an ADLS Gen2 directory). A path ending in
 *    `/` is a folder only. An empty folder with neither does not exist.
 *  - Created is null unless the store keeps a creation time (S3 does not,
 *    Azure does). A folder has no size and no last-modified time, so both are
 *    null for it, and for a folder in Child items.
 *  - Content MD5 is computed from the object's bytes, as on `fs`, not taken
 *    from the store's own hash, which a multipart or block upload leaves unset
 *    or not an MD5.
 *  - It is not empty holds for a folder that holds a key. A folder known only
 *    by its own entry is checked for one.
 *
 * CONFINEMENT. The path becomes a key through `objectKey`, under the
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
import { objectKey } from './remote-object.js';
import type { RemoteListedObject } from './remote-delete.js';
import type { ActivityEvent } from './types.js';

const ABORTED = 'file activity aborted';

/** What a store's HEAD found at a key: an object, the store's own folder entry, or nothing. */
export type RemoteHead =
  | (RemoteListedObject & {
      readonly type: 'file';
      /** The creation time (epoch ms), when the store keeps one. */
      readonly created?: number;
    })
  | { readonly type: 'directory' };

/** What Get metadata needs of a store. Each call throws a classified `DatasetIoError`. */
export interface RemoteMetadataStore {
  readonly prefix: string | undefined;
  /** How a key or folder (`…/`) is named in the outputs. */
  label(key: string): string;
  /** What is at `key`, or `null` when nothing is. */
  head(key: string, signal: AbortSignal): Promise<RemoteHead | null>;
  /**
   * Whether {@link head} can find a folder by its own entry. When it cannot, a
   * path ending in `/` skips the HEAD and goes straight to the listing.
   */
  readonly folderEntries: boolean;
  /** Whether any key starts with `folder` (ending in `/`). */
  folderHasEntry(folder: string, signal: AbortSignal): Promise<boolean>;
  /**
   * The objects in `folder` (ending in `/`), directly in it or at every depth,
   * and the subfolders the store names (each ending in `/`). A folder marker
   * may be among the objects, as a key ending in `/`.
   */
  listEntries(
    folder: string,
    options: {
      readonly recursive: boolean;
      readonly maxEntries: number;
      readonly signal: AbortSignal;
    },
  ): Promise<{ objects: readonly RemoteListedObject[]; folders: readonly string[] }>;
  /** The object's bytes as they arrive. */
  bytes(key: string, signal: AbortSignal): AsyncIterable<Buffer>;
}

type Item =
  | { readonly type: 'file'; readonly key: string; readonly head: RemoteHead & { type: 'file' } }
  | {
      readonly type: 'directory';
      readonly key: string;
      /** Found by its own entry, so not known to hold a key. */
      readonly byEntry: boolean;
    };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A thrown error as the node's failure: a classified store error keeps its kind. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (signal.aborted) return failed('cancelled', ABORTED);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failed('permanent', errorText(err));
}

const isoOf = (ms: number | undefined): string | null =>
  ms !== undefined && Number.isFinite(ms) ? new Date(ms).toISOString() : null;

/** The object at `key`, else the folder `key` (its entry, or `key/`), else `null`. */
async function locate(
  store: RemoteMetadataStore,
  key: string,
  folderOnly: boolean,
  signal: AbortSignal,
): Promise<Item | null> {
  if (!folderOnly || store.folderEntries) {
    const head = await store.head(key, signal);
    if (head?.type === 'directory') return { type: 'directory', key, byEntry: true };
    if (head?.type === 'file' && !folderOnly) return { type: 'file', key, head };
  }
  return (await store.folderHasEntry(`${key}/`, signal))
    ? { type: 'directory', key, byEntry: false }
    : null;
}

async function md5Of(store: RemoteMetadataStore, key: string, signal: AbortSignal) {
  const hash = createHash('md5');
  for await (const chunk of store.bytes(key, signal)) hash.update(chunk);
  return hash.digest('base64');
}

/**
 * A folder's child items: objects and subfolders directly in it, or with
 * Include subfolders at every depth, each subfolder derived from the keys below
 * it (and from a folder marker or entry). Named, filtered and ordered as on `fs`.
 */
async function childItemsOf(
  store: RemoteMetadataStore,
  folder: string,
  input: GetMetadataConfig,
  signal: AbortSignal,
): Promise<ChildItem[] | ActivityEvent> {
  const window = modifiedWindow(input.modifiedStart, input.modifiedEnd);
  if (!window.ok) return failed('permanent', window.error);
  const timed = input.modifiedStart !== undefined || input.modifiedEnd !== undefined;
  const matches = wildcardMatcher(input.childFilter);
  const listed = await store.listEntries(folder, {
    recursive: input.recursive,
    maxEntries: DEFAULT_MAX_LIST_ENTRIES,
    signal,
  });
  const folders = new Set(listed.folders.map((f) => f.slice(folder.length, -1)));
  const files: RemoteListedObject[] = [];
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
async function waitUntilUnmet(
  store: RemoteMetadataStore,
  input: GetMetadataConfig & { readonly path: string },
  item: Item,
  signal: AbortSignal,
): Promise<ActivityEvent | null> {
  switch (input.waitUntil) {
    case 'exists':
    case 'off':
      return null;
    case 'nonEmpty':
      if (item.type === 'file' ? item.head.size > 0 : !item.byEntry) return null;
      // A folder found by its own entry may hold nothing.
      if (item.type === 'directory' && (await store.folderHasEntry(`${item.key}/`, signal))) {
        return null;
      }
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

export async function doRemoteGetMetadata(
  store: RemoteMetadataStore,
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
  const resolved = objectKey(store.prefix, folderOnly ? input.path.slice(0, -1) : input.path);
  if (!resolved.ok) return failed('permanent', resolved.error);
  if (signal.aborted) return failed('cancelled', ABORTED);
  const key = resolved.key;

  let item: Item | null;
  try {
    item = await locate(store, key, folderOnly, signal);
    if (waiting && item !== null) {
      const unmet = await waitUntilUnmet(store, input, item, signal);
      if (unmet !== null) return unmet;
    }
  } catch (err) {
    return failFrom(err, signal);
  }
  if (item === null) {
    if (waiting) return notYet(input, `'${input.path}' does not exist yet`);
    if (answersMissing) {
      return {
        type: 'succeeded',
        outputs: { path: store.label(key), ...emptyGetMetadataFields(), exists: false },
      };
    }
    return failed('permanent', `'${input.path}' does not exist`);
  }
  const path = store.label(`${key}${item.type === 'directory' ? '/' : ''}`);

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
    if (ticked.has('created')) fields.created = isoOf(item.head.created);
    if (ticked.has('lastModified')) fields.lastModified = isoOf(item.head.lastModified);
  }
  try {
    if (ticked.has('contentMD5') && item.type === 'file') {
      fields.contentMD5 = await md5Of(store, key, signal);
    }
    if (ticked.has('childItems')) {
      const items = await childItemsOf(store, `${key}/`, input, signal);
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
