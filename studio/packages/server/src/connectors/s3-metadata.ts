/**
 * #1404 OR13 S3c — Get metadata on an `s3` connection (catalogue §4.3). The
 * rules are every object store's (`remote-metadata.ts`); this is how S3 heads,
 * lists and reads. S3 has no folders, only keys with `/` in them, and keeps no
 * creation time, so Created is always null.
 */
import type { GetMetadataConfig } from '@autonomy-studio/shared';
import type { FileColumnsReader } from './fs-metadata.js';
import { doRemoteGetMetadata } from './remote-metadata.js';
import {
  s3FolderHasEntry,
  s3ListEntries,
  s3ObjectBytes,
  s3ObjectHead,
  type S3ConnectionConfig,
  type S3Target,
} from './s3-client.js';
import type { ActivityEvent } from './types.js';

export function doS3GetMetadata(
  config: S3ConnectionConfig,
  target: S3Target,
  input: GetMetadataConfig & { readonly path: string },
  signal: AbortSignal,
  readColumns?: FileColumnsReader,
): Promise<ActivityEvent> {
  return doRemoteGetMetadata(
    {
      prefix: config.prefix,
      label: (key) => `s3://${target.bucket}/${key}`,
      async head(key, s) {
        const head = await s3ObjectHead(target, key, s);
        return head === null ? null : { type: 'file', ...head };
      },
      // S3 has no folder entries: a path ending in `/` is only listed.
      folderEntries: false,
      folderHasEntry: (folder, s) => s3FolderHasEntry(target, folder, s),
      listEntries: (folder, options) => s3ListEntries(target, folder, options),
      bytes: (key, s) => s3ObjectBytes(target, key, s),
    },
    input,
    signal,
    readColumns,
  );
}
