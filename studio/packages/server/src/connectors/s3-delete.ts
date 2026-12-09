/**
 * #1404 OR13 S3b — Delete on an `s3` connection (catalogue §4.4). The rules
 * are every object store's (`remote-delete.ts`); this is how S3 lists, heads
 * and deletes. S3 answers a DELETE the same whether or not the object is there.
 */
import type { DeleteConfig } from '@autonomy-studio/shared';
import { runRemoteDelete } from './remote-delete.js';
import {
  s3DeleteObject,
  s3ListObjects,
  s3ObjectHead,
  type S3ConnectionConfig,
  type S3Target,
} from './s3-client.js';
import type { ActivityEvent } from './types.js';

export function runS3Delete(
  config: S3ConnectionConfig,
  target: S3Target,
  input: DeleteConfig,
  signal: AbortSignal,
): AsyncGenerator<ActivityEvent> {
  return runRemoteDelete(
    {
      kind: 's3',
      noun: 'object',
      noFolders: 'S3 has no folders to remove: a folder is gone once its last object is',
      prefix: config.prefix,
      writable: config.writable,
      label: (key) => `s3://${target.bucket}/${key}`,
      head: (key, s) => s3ObjectHead(target, key, s),
      list: (folder, options) => s3ListObjects(target, folder, options),
      remove: (key, s) => s3DeleteObject(target, key, s),
    },
    input,
    signal,
  );
}
