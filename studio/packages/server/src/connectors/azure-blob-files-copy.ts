/**
 * #1404 OR13 S4e — Copy · Files as-is with an `azure_blob` connection at
 * either end. The rules are every object store's (`remote-files-copy.ts`);
 * this is how Azure Blob reads properties, lists, reads, deletes and writes a
 * blob. An ADLS Gen2 directory is not a file: named as a source file it does
 * not exist, and a folder's listing leaves it out. The self-copy check knows a
 * blob by its endpoint, container and name.
 */
import {
  AZURE_BLOB_EXISTS,
  azureBlobDelete,
  azureBlobExists,
  azureBlobGet,
  azureBlobLabel,
  azureBlobListObjects,
  azureBlobProperties,
  azureBlobUpload,
  type AzureBlobConnectionConfig,
  type AzureBlobTarget,
} from './azure-blob-client.js';
import { responseBytes } from './remote-object.js';
import type { FilesCopyStore } from './remote-files-copy.js';

export function azureBlobFilesStore(
  config: AzureBlobConnectionConfig,
  target: AzureBlobTarget,
): FilesCopyStore {
  const host = config.endpoint ?? `${config.account}.blob.core.windows.net`;
  return {
    kind: 'azure_blob',
    secretName:
      config.auth === 'sas'
        ? 'SAS token'
        : config.auth === 'service_principal'
          ? 'client secret'
          : 'storage account key',
    prefix: config.prefix,
    writable: config.writable,
    label: (key) => azureBlobLabel(target, key),
    identity: (key) => `azure_blob:${host}/${config.container}/${key}`,
    head: async (key, signal) => {
      const props = await azureBlobProperties(target, key, signal);
      return props === null || props.directory ? null : props;
    },
    list: (folder, options) => azureBlobListObjects(target, folder, options),
    async get(key, signal) {
      const got = await azureBlobGet(target, key, signal);
      if (typeof got === 'number') return got;
      return {
        chunks: responseBytes(got.response, got.what, signal),
        close: async () => {
          await got.response.body?.cancel().catch(() => undefined);
        },
      };
    },
    remove: (key, signal) => azureBlobDelete(target, key, signal),
    exists: (key, signal) => azureBlobExists(target, key, signal),
    async upload(key, chunks, noClobber, signal) {
      const result = await azureBlobUpload(target, key, chunks, { ifNoneMatch: noClobber, signal });
      return result === AZURE_BLOB_EXISTS ? 'exists' : 'written';
    },
  };
}
