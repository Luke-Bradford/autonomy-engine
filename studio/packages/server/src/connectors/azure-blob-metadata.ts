/**
 * #1404 OR13 S4d — Get metadata on an `azure_blob` connection (catalogue
 * §4.3). The rules are every object store's (`remote-metadata.ts`); this is
 * how Azure Blob reads properties, lists and reads. Azure keeps a creation
 * time, so Created is filled for a blob. An ADLS Gen2 directory is a folder,
 * even an empty one: Get Blob Properties names it, and a listing names it as a
 * subfolder.
 */
import type { GetMetadataConfig } from '@autonomy-studio/shared';
import {
  azureBlobBytes,
  azureBlobFolderHasEntry,
  azureBlobLabel,
  azureBlobListEntries,
  azureBlobProperties,
  type AzureBlobConnectionConfig,
  type AzureBlobTarget,
} from './azure-blob-client.js';
import type { FileColumnsReader } from './fs-metadata.js';
import { doRemoteGetMetadata } from './remote-metadata.js';
import type { ActivityEvent } from './types.js';

export function doAzureBlobGetMetadata(
  config: AzureBlobConnectionConfig,
  target: AzureBlobTarget,
  input: GetMetadataConfig & { readonly path: string },
  signal: AbortSignal,
  readColumns?: FileColumnsReader,
): Promise<ActivityEvent> {
  return doRemoteGetMetadata(
    {
      prefix: config.prefix,
      label: (key) => azureBlobLabel(target, key),
      async head(key, s) {
        const props = await azureBlobProperties(target, key, s);
        if (props === null) return null;
        if (props.directory) return { type: 'directory' };
        const { key: name, size, lastModified, created } = props;
        return { type: 'file', key: name, size, lastModified, created };
      },
      folderEntries: true,
      folderHasEntry: (folder, s) => azureBlobFolderHasEntry(target, folder, s),
      listEntries: (folder, options) => azureBlobListEntries(target, folder, options),
      bytes: (key, s) => azureBlobBytes(target, key, s),
    },
    input,
    signal,
    readColumns,
  );
}
