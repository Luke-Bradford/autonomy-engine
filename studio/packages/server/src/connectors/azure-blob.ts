import {
  COPY_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  DEFAULT_MAX_LIST_ENTRIES,
  DELETE_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  azureBlobConnectionConfigSchema,
  deleteConfigSchema,
  formatZodIssues,
  getMetadataConfigSchema,
  getMetadataKindIssue,
  type DatasetAddress,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { failed } from './activity-events.js';
import {
  AZURE_BLOB_DATASET_KINDS,
  azureBlobBytes,
  azureBlobLabel,
  azureBlobListFolder,
  azureBlobName,
  azureBlobProbe,
  azureBlobTargetFrom,
  type AzureBlobConnectionConfig,
  type AzureBlobTarget,
} from './azure-blob-client.js';
import { runAzureBlobDelete } from './azure-blob-delete.js';
import { azureBlobFilesStore } from './azure-blob-files-copy.js';
import { doAzureBlobGetMetadata } from './azure-blob-metadata.js';
import { refuseForeignSink, writeRowsToSink } from './copy-sink.js';
import { runCopyActivity } from './copy.js';
import { DatasetIoError } from './dataset-io-error.js';
import {
  decodeBytes,
  delimitedCoercionFor,
  delimitedConfigFor,
  describeDelimitedColumnsFrom,
  readDelimitedFilesFrom,
  type DelimitedFile,
} from './delimited-io.js';
import { byName, noWildcardMatch, wildcardPathOf } from './file-wildcard.js';
import { wildcardMatcher } from './fs-select.js';
import { runLookupActivity } from './lookup.js';
import { runRemoteFilesCopy } from './remote-files-copy.js';
import type { SourceIo } from './source-io.js';
import type { ActivityContext, ActivityEvent, ConnectorAdapter } from './types.js';
import { COPY_BATCH_ROWS } from '../limits.js';

/**
 * #1404 OR13 S4a — the `azure_blob` connector: an Azure Blob Storage container
 * (an ADLS Gen2 one too, through its Blob endpoint, or the Azurite emulator)
 * as the SOURCE store of a rows Copy and a Lookup, for `delimited` datasets.
 *
 * It reads through the SAME delimited parser `fs` and `s3` do, so a CSV here
 * and the same CSV on a disk yield the same rows and are refused in the same
 * words. Only how the bytes arrive differs (`azure-blob-client.ts`). A path
 * whose file name is a wildcard (`in/2026/*.csv`) reads every blob directly in
 * that folder the name matches, in name order, as one source.
 *
 * S4b (#1404): it is also a SINK store — a rows Copy from any source writes a
 * delimited blob here (`azure-blob-sink.ts`, through `copy-sink.ts`), when the
 * connection's `writable` allows it.
 *
 * S4c (#1404): Delete removes one blob, or a folder's matches
 * (`azure-blob-delete.ts`).
 *
 * S4d (#1404): Get metadata reads a blob's or a folder's facts, or a
 * delimited dataset's (`azure-blob-metadata.ts`).
 *
 * S4e (#1404): Copy · Files as-is from azure_blob to fs, s3 or azure_blob, and
 * into azure_blob from fs or s3 (`remote-files-copy.ts`, with Azure's store in
 * `azure-blob-files-copy.ts`).
 *
 * Not yet, and refused rather than half-done: service-principal sign-in and
 * the other file formats. Each is a later slice of #1404.
 */

function parseConfig(config: Record<string, unknown>): AzureBlobConnectionConfig {
  const cfg = azureBlobConnectionConfigSchema.safeParse(config);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid azure_blob connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  return cfg.data;
}

const NO_SECRET =
  'this azure_blob connection has no secret — bind the account key, the SAS token or the client secret as the connection secret';

function requireSecret(secret: string | null): string {
  if (secret === null || secret === '') throw new DatasetIoError('permanent', NO_SECRET);
  return secret;
}

/** The dataset's blob, confined under the prefix, and its parsed config. */
function blobOf(
  config: AzureBlobConnectionConfig,
  dataset: { readonly kind: DatasetKind; readonly config: Record<string, unknown> },
) {
  if (!AZURE_BLOB_DATASET_KINDS.includes(dataset.kind)) {
    throw new DatasetIoError(
      'permanent',
      `an azure_blob connection reads ${AZURE_BLOB_DATASET_KINDS.map((k) => `'${k}'`).join(', ')} datasets; this one is '${dataset.kind}'`,
    );
  }
  const delimited = delimitedConfigFor(dataset.kind, dataset.config);
  // A wildcard folder is refused here, before any request.
  const wildcard = wildcardPathOf(delimited.path);
  const name = azureBlobName(config.prefix, delimited.path);
  if (!name.ok) throw new DatasetIoError('permanent', name.error);
  return { name: name.key, delimited, wildcard };
}

/**
 * The blobs a read covers: the one its name names, or every blob directly in
 * the name's folder whose file name the wildcard matches, in name order. Each
 * one's text is inflated when the dataset says gzip, and fetched only when
 * reached.
 */
async function filesOf(
  target: AzureBlobTarget,
  blob: ReturnType<typeof blobOf>,
  signal: AbortSignal | undefined,
): Promise<readonly DelimitedFile[]> {
  const { encoding, compression } = blob.delimited;
  const fileAt = (name: string): DelimitedFile => {
    const label = azureBlobLabel(target, name);
    return {
      label,
      text: () => decodeBytes(azureBlobBytes(target, name, signal), label, encoding, compression),
    };
  };
  if (blob.wildcard === null) return [fileAt(blob.name)];

  const { pattern } = blob.wildcard;
  // The name ends in the pattern, so its folder is the rest: `''` or `…/`.
  const folder = blob.name.slice(0, blob.name.length - pattern.length);
  const matches = wildcardMatcher(pattern);
  const names = await azureBlobListFolder(target, folder, {
    maxEntries: DEFAULT_MAX_LIST_ENTRIES,
    signal,
  });
  const matched = names.filter((name) => matches(name.slice(folder.length))).sort(byName);
  if (matched.length === 0) throw noWildcardMatch(azureBlobLabel(target, folder), pattern);
  return matched.map(fileAt);
}

/** The SourceIo for one dispatch: config and secret already checked. */
function sourceFor(config: AzureBlobConnectionConfig, target: AzureBlobTarget): SourceIo {
  return {
    sourceCoercion: (dataset) => delimitedCoercionFor(dataset.config),
    async *readBatches({ dataset, signal, batchRows }) {
      const blob = blobOf(config, dataset);
      const files = await filesOf(target, blob, signal);
      yield* readDelimitedFilesFrom(files, blob.delimited, batchRows ?? COPY_BATCH_ROWS, signal);
    },
  };
}

/**
 * #1404 OR13 S4d — Get metadata on a path, or on a delimited dataset chosen on
 * Source, whose columns its own reader describes.
 */
async function getMetadataOn(
  config: AzureBlobConnectionConfig,
  target: AzureBlobTarget,
  ctx: ActivityContext,
): Promise<ActivityEvent> {
  const input = getMetadataConfigSchema.safeParse(ctx.input);
  if (!input.success) {
    return failed(
      'permanent',
      `invalid get_metadata activity config: ${formatZodIssues(input.error.issues)}`,
    );
  }
  const dataset = ctx.datasets?.source;
  const issue = getMetadataKindIssue(input.data, 'azure_blob', dataset !== undefined);
  if (issue !== undefined) return failed('permanent', issue);
  if (dataset === undefined) {
    // `getMetadataKindIssue` has refused a missing path; never end silently.
    if (input.data.path === undefined) {
      return failed('permanent', 'File or folder path is required on an azure_blob connection');
    }
    const { path } = input.data;
    return doAzureBlobGetMetadata(config, target, { ...input.data, path }, ctx.signal);
  }
  let blob: ReturnType<typeof blobOf>;
  try {
    blob = blobOf(config, dataset);
  } catch (err) {
    return failed('permanent', err instanceof Error ? err.message : String(err));
  }
  if (blob.wildcard !== null) {
    return failed(
      'permanent',
      "Get metadata reads one blob, and this dataset's path is a wildcard; name one file",
    );
  }
  const { encoding, compression, path } = blob.delimited;
  const label = azureBlobLabel(target, blob.name);
  return doAzureBlobGetMetadata(config, target, { ...input.data, path }, ctx.signal, async () =>
    (
      await describeDelimitedColumnsFrom(
        decodeBytes(azureBlobBytes(target, blob.name, ctx.signal), label, encoding, compression),
        label,
        blob.delimited,
        ctx.signal,
      )
    ).map((name) => ({ name, type: 'string' })),
  );
}

export const azureBlobAdapter: ConnectorAdapter = {
  kind: 'azure_blob',
  configSchema: azureBlobConnectionConfigSchema,

  // Where the dataset is, for the run record and the self-copy gate. No request
  // is sent: the endpoint, account, container and name are the identity.
  async resolveDatasetAddress({ connectionConfig, dataset }): Promise<DatasetAddress> {
    const config = parseConfig(connectionConfig);
    const blob = blobOf(config, dataset);
    const store = `${config.endpoint ?? `${config.account}.blob.core.windows.net`}/${config.container}`;
    return { kind: 'azure_blob', store, storeIdentity: null, object: blob.name };
  },

  async testConnection(config, secret) {
    const cfg = azureBlobConnectionConfigSchema.safeParse(config);
    if (!cfg.success) {
      return {
        ok: false,
        error: `invalid azure_blob connection config: ${formatZodIssues(cfg.error.issues)}`,
      };
    }
    if (secret === null || secret === '') return { ok: false, error: NO_SECRET };
    try {
      await azureBlobProbe(azureBlobTargetFrom(cfg.data, secret), cfg.data.prefix, undefined);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, probed: 'liveness' };
  },

  async *runActivity(
    ctx: ActivityContext,
    secret: string | null,
    _secretFields?: Readonly<Record<string, string>>,
    // The SINK's credential: an azure_blob source writing into a postgres sink
    // needs it. Never placed in `ctx` or an event.
    sinkSecret?: string | null,
  ): AsyncIterable<ActivityEvent> {
    let config: AzureBlobConnectionConfig;
    let target: AzureBlobTarget;
    try {
      config = parseConfig(ctx.connectionConfig);
      target = azureBlobTargetFrom(config, requireSecret(secret));
    } catch (err) {
      yield failed('permanent', err instanceof Error ? err.message : String(err));
      return;
    }
    if (ctx.signal.aborted) {
      yield failed('cancelled', 'dataset read aborted');
      return;
    }
    const source = sourceFor(config, target);

    if (ctx.activityType === COPY_ACTIVITY_TYPE) {
      yield* runCopyActivity(ctx, {
        ...source,
        refuseSink: refuseForeignSink,
        describeSource: async ({ dataset, signal }) => {
          // A wildcard's columns are its first blob's; the read refuses a
          // later blob that differs.
          const blob = blobOf(config, dataset);
          const [first] = await filesOf(target, blob, signal);
          return describeDelimitedColumnsFrom(first!.text(), first!.label, blob.delimited, signal);
        },
        writeRows: ({ batches, ...args }) =>
          writeRowsToSink({ ...args, sinkSecret: sinkSecret ?? null }, batches),
      });
      return;
    }

    if (ctx.activityType === COPY_FILES_ACTIVITY_TYPE) {
      yield* runRemoteFilesCopy(
        ctx,
        { kind: 'store', store: azureBlobFilesStore(config, target) },
        sinkSecret ?? null,
      );
      return;
    }

    if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
      yield* runLookupActivity(ctx, source);
      return;
    }

    if (ctx.activityType === DELETE_ACTIVITY_TYPE) {
      const input = deleteConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid delete activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield* runAzureBlobDelete(config, target, input.data, ctx.signal);
      return;
    }

    if (ctx.activityType === GET_METADATA_ACTIVITY_TYPE) {
      yield await getMetadataOn(config, target, ctx);
      return;
    }

    yield failed(
      'permanent',
      `an azure_blob connection does not run '${ctx.activityType}' yet — it reads delimited datasets for Copy and Lookup, and runs Copy · Files as-is, Delete and Get metadata`,
    );
  },
};
