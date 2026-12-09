/**
 * #1404 OR13 S4c — Delete on an `azure_blob` connection (catalogue §4.4). The
 * rules are every object store's (`remote-delete.ts`); this is how Azure Blob
 * lists, reads properties and deletes. A blob already gone when its delete
 * arrives is counted, as on S3. An ADLS Gen2 directory is not a file: the
 * listing leaves it out, and it stays.
 */
import type { DeleteConfig } from '@autonomy-studio/shared';
import {
  azureBlobDelete,
  azureBlobLabel,
  azureBlobListObjects,
  azureBlobProperties,
  type AzureBlobConnectionConfig,
  type AzureBlobTarget,
} from './azure-blob-client.js';
import { runRemoteDelete } from './remote-delete.js';
import type { ActivityEvent } from './types.js';

export function runAzureBlobDelete(
  config: AzureBlobConnectionConfig,
  target: AzureBlobTarget,
  input: DeleteConfig,
  signal: AbortSignal,
): AsyncGenerator<ActivityEvent> {
  return runRemoteDelete(
    {
      kind: 'azure_blob',
      noun: 'blob',
      noFolders:
        'Delete empty folders is not supported on Azure Blob: a folder is gone once its last blob is, and an ADLS Gen2 directory is kept',
      prefix: config.prefix,
      writable: config.writable,
      label: (key) => azureBlobLabel(target, key),
      // An ADLS Gen2 directory named as a file is not one: nothing to delete.
      head: async (key, s) => {
        const props = await azureBlobProperties(target, key, s);
        return props === null || props.directory ? null : props;
      },
      list: (folder, options) => azureBlobListObjects(target, folder, options),
      remove: (key, s) => azureBlobDelete(target, key, s),
    },
    input,
    signal,
  );
}
