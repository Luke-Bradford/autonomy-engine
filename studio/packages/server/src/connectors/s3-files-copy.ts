/**
 * #1404 OR13 S3d — Copy · Files as-is with an `s3` connection at either end.
 * The rules are every object store's (`remote-files-copy.ts`); this is how S3
 * heads, lists, reads, deletes and writes an object. The self-copy check knows
 * an object by its endpoint, bucket and key.
 */
import {
  S3_OBJECT_EXISTS,
  s3DeleteObject,
  s3GetObject,
  s3ListObjects,
  s3ObjectExists,
  s3ObjectHead,
  s3ResponseBytes,
  s3Upload,
  type S3ConnectionConfig,
  type S3Target,
} from './s3-client.js';
import type { FilesCopyStore } from './remote-files-copy.js';

export function s3FilesStore(config: S3ConnectionConfig, target: S3Target): FilesCopyStore {
  const host = config.endpoint ?? `s3.${config.region}.amazonaws.com`;
  return {
    kind: 's3',
    secretName: 'secret access key',
    prefix: config.prefix,
    writable: config.writable,
    label: (key) => `s3://${target.bucket}/${key}`,
    identity: (key) => `s3:${host}/${config.bucket}/${key}`,
    head: (key, signal) => s3ObjectHead(target, key, signal),
    list: (folder, options) => s3ListObjects(target, folder, options),
    async get(key, signal) {
      const got = await s3GetObject(target, key, signal);
      if (typeof got === 'number') return got;
      return {
        chunks: s3ResponseBytes(got.response, got.what, signal),
        close: async () => {
          await got.response.body?.cancel().catch(() => undefined);
        },
      };
    },
    remove: (key, signal) => s3DeleteObject(target, key, signal),
    exists: (key, signal) => s3ObjectExists(target, key, signal),
    async upload(key, chunks, noClobber, signal) {
      const result = await s3Upload(target, key, chunks, { ifNoneMatch: noClobber, signal });
      return result === S3_OBJECT_EXISTS ? 'exists' : 'written';
    },
  };
}
