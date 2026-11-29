import {
  COPY_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  DEFAULT_MAX_LIST_ENTRIES,
  DELETE_ACTIVITY_TYPE,
  deleteConfigSchema,
  GET_METADATA_ACTIVITY_TYPE,
  getMetadataConfigSchema,
  getMetadataKindIssue,
  LOOKUP_ACTIVITY_TYPE,
  formatZodIssues,
  s3ConnectionConfigSchema,
  type DatasetAddress,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { failed } from './activity-events.js';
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
import { runS3Delete } from './s3-delete.js';
import { runRemoteFilesCopy } from './remote-files-copy.js';
import { s3FilesStore } from './s3-files-copy.js';
import { doS3GetMetadata } from './s3-metadata.js';
import {
  S3_DATASET_KINDS,
  s3ObjectBytes,
  s3ListFolder,
  s3ObjectKey,
  s3ProbeList,
  s3TargetFrom,
  type S3ConnectionConfig,
  type S3Target,
} from './s3-client.js';
import type { SourceIo } from './source-io.js';
import type { ActivityContext, ActivityEvent, ConnectorAdapter } from './types.js';
import { COPY_BATCH_ROWS } from '../limits.js';

/**
 * #1404 OR13 S1 — the `s3` connector: an S3 bucket (or an S3-compatible store)
 * as the SOURCE store of a rows Copy and a Lookup, for `delimited` datasets.
 *
 * It reads through the SAME delimited parser `fs` does — `delimited-io.ts`'s
 * row loop over the object's bytes — so a CSV on S3 and the same CSV on a disk
 * yield the same rows and are refused in the same words. Only how the bytes
 * arrive differs (`s3-client.ts`).
 *
 * S2 (#1404): a path whose file name is a wildcard (`in/2026/*.csv`) reads
 * every object directly in that folder the name matches, in key order, as one
 * source (`file-wildcard.ts`).
 *
 * S3a (#1404): S3 is also a SINK store — a rows Copy from any source writes a
 * delimited object here (`s3-sink.ts`, through `copy-sink.ts`), when the
 * connection's `writable` allows it.
 *
 * S3b (#1404): Delete removes one object, or a folder's matches
 * (`s3-delete.ts`).
 *
 * S3c (#1404): Get metadata reads an object's or a folder's facts, or a
 * delimited dataset's (`s3-metadata.ts`).
 *
 * S3d (#1404): Copy · Files as-is from s3 to fs or s3, and from fs to s3
 * (`remote-files-copy.ts`, with S3's store in `s3-files-copy.ts`); S4e (#1404)
 * adds azure_blob at either end.
 *
 * Not yet, and refused rather than half-done: the other file formats.
 */

export { S3_DATASET_KINDS };

function parseConfig(config: Record<string, unknown>): S3ConnectionConfig {
  const cfg = s3ConnectionConfigSchema.safeParse(config);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid s3 connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  return cfg.data;
}

function requireSecret(secret: string | null): string {
  if (secret === null || secret === '') {
    throw new DatasetIoError(
      'permanent',
      'this s3 connection has no secret — bind the secret access key as the connection secret',
    );
  }
  return secret;
}

/** The dataset's object, confined under the prefix, and its parsed config. */
function objectOf(
  config: S3ConnectionConfig,
  dataset: { readonly kind: DatasetKind; readonly config: Record<string, unknown> },
) {
  if (!S3_DATASET_KINDS.includes(dataset.kind)) {
    throw new DatasetIoError(
      'permanent',
      `an s3 connection reads ${S3_DATASET_KINDS.map((k) => `'${k}'`).join(', ')} datasets; this one is '${dataset.kind}'`,
    );
  }
  const delimited = delimitedConfigFor(dataset.kind, dataset.config);
  // A wildcard folder is refused here, before any request.
  const wildcard = wildcardPathOf(delimited.path);
  const key = s3ObjectKey(config.prefix, delimited.path);
  if (!key.ok) throw new DatasetIoError('permanent', key.error);
  return { key: key.key, delimited, wildcard };
}

/**
 * The objects a read covers: the one its key names, or every object directly
 * in the key's folder whose name the wildcard matches, in key order. Each one's
 * text is inflated when the dataset says gzip, and fetched only when reached.
 */
async function filesOf(
  target: S3Target,
  object: ReturnType<typeof objectOf>,
  signal: AbortSignal | undefined,
): Promise<readonly DelimitedFile[]> {
  const { encoding, compression } = object.delimited;
  const fileAt = (key: string): DelimitedFile => {
    const label = `s3://${target.bucket}/${key}`;
    return {
      label,
      text: () => decodeBytes(s3ObjectBytes(target, key, signal), label, encoding, compression),
    };
  };
  if (object.wildcard === null) return [fileAt(object.key)];

  const { pattern } = object.wildcard;
  // The key ends in the pattern, so its folder is the rest: `''` or `…/`.
  const folder = object.key.slice(0, object.key.length - pattern.length);
  const matches = wildcardMatcher(pattern);
  const keys = await s3ListFolder(target, folder, {
    maxEntries: DEFAULT_MAX_LIST_ENTRIES,
    signal,
  });
  const matched = keys.filter((key) => matches(key.slice(folder.length))).sort(byName);
  if (matched.length === 0) throw noWildcardMatch(`s3://${target.bucket}/${folder}`, pattern);
  return matched.map(fileAt);
}

/** Every row the dataset's objects hold, in batches. */
async function* rowsOf(
  config: S3ConnectionConfig,
  target: S3Target,
  dataset: Parameters<SourceIo['readBatches']>[0]['dataset'],
  signal: AbortSignal | undefined,
  batchRows: number,
): AsyncGenerator<Record<string, unknown>[], void, undefined> {
  const object = objectOf(config, dataset);
  const files = await filesOf(target, object, signal);
  yield* readDelimitedFilesFrom(files, object.delimited, batchRows, signal);
}

/** The SourceIo for one dispatch: config and secret already checked. */
function sourceFor(config: S3ConnectionConfig, target: S3Target): SourceIo {
  return {
    sourceCoercion: (dataset) => delimitedCoercionFor(dataset.config),
    readBatches: ({ dataset, signal, batchRows }) =>
      rowsOf(config, target, dataset, signal, batchRows ?? COPY_BATCH_ROWS),
  };
}

/**
 * #1404 OR13 S3c — Get metadata on a path, or on a delimited dataset chosen on
 * Source, whose columns its own reader describes.
 */
async function getMetadataOn(
  config: S3ConnectionConfig,
  target: S3Target,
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
  const issue = getMetadataKindIssue(input.data, 's3', dataset !== undefined);
  if (issue !== undefined) return failed('permanent', issue);
  if (dataset === undefined) {
    // `getMetadataKindIssue` has refused a missing path; never end silently.
    if (input.data.path === undefined) {
      return failed('permanent', 'File or folder path is required on an s3 connection');
    }
    return doS3GetMetadata(config, target, { ...input.data, path: input.data.path }, ctx.signal);
  }
  let object: ReturnType<typeof objectOf>;
  try {
    object = objectOf(config, dataset);
  } catch (err) {
    return failed('permanent', err instanceof Error ? err.message : String(err));
  }
  if (object.wildcard !== null) {
    return failed(
      'permanent',
      "Get metadata reads one object, and this dataset's path is a wildcard; name one file",
    );
  }
  const { encoding, compression, path } = object.delimited;
  const label = `s3://${target.bucket}/${object.key}`;
  return doS3GetMetadata(config, target, { ...input.data, path }, ctx.signal, async () =>
    (
      await describeDelimitedColumnsFrom(
        decodeBytes(s3ObjectBytes(target, object.key, ctx.signal), label, encoding, compression),
        label,
        object.delimited,
        ctx.signal,
      )
    ).map((name) => ({ name, type: 'string' })),
  );
}

export const s3Adapter: ConnectorAdapter = {
  kind: 's3',
  configSchema: s3ConnectionConfigSchema,

  // Where the dataset is, for the run record and the self-copy gate. No request
  // is sent: S3 has no inode, and the endpoint, bucket and key are the
  // identity, so an s3 → s3 copy onto its own object is refused.
  async resolveDatasetAddress({ connectionConfig, dataset }): Promise<DatasetAddress> {
    const config = parseConfig(connectionConfig);
    const object = objectOf(config, dataset);
    const store = `${config.endpoint ?? `s3.${config.region}.amazonaws.com`}/${config.bucket}`;
    return { kind: 's3', store, storeIdentity: null, object: object.key };
  },

  async testConnection(config, secret) {
    const cfg = s3ConnectionConfigSchema.safeParse(config);
    if (!cfg.success) {
      return {
        ok: false,
        error: `invalid s3 connection config: ${formatZodIssues(cfg.error.issues)}`,
      };
    }
    if (secret === null || secret === '') {
      return {
        ok: false,
        error:
          'this s3 connection has no secret — bind the secret access key as the connection secret',
      };
    }
    try {
      await s3ProbeList(s3TargetFrom(cfg.data, secret), cfg.data.prefix, undefined);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, probed: 'liveness' };
  },

  async *runActivity(
    ctx: ActivityContext,
    secret: string | null,
    _secretFields?: Readonly<Record<string, string>>,
    // The SINK's credential: an s3 source writing into a postgres sink needs it.
    // Never placed in `ctx` or an event.
    sinkSecret?: string | null,
  ): AsyncIterable<ActivityEvent> {
    let config: S3ConnectionConfig;
    let target: S3Target;
    try {
      config = parseConfig(ctx.connectionConfig);
      target = s3TargetFrom(config, requireSecret(secret));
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
          // A wildcard's columns are its first object's; the read refuses a
          // later object that differs.
          const object = objectOf(config, dataset);
          const [first] = await filesOf(target, object, signal);
          return describeDelimitedColumnsFrom(
            first!.text(),
            first!.label,
            object.delimited,
            signal,
          );
        },
        writeRows: ({ batches, ...args }) =>
          writeRowsToSink({ ...args, sinkSecret: sinkSecret ?? null }, batches),
      });
      return;
    }

    if (ctx.activityType === COPY_FILES_ACTIVITY_TYPE) {
      yield* runRemoteFilesCopy(
        ctx,
        { kind: 'store', store: s3FilesStore(config, target) },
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
      yield* runS3Delete(config, target, input.data, ctx.signal);
      return;
    }

    if (ctx.activityType === GET_METADATA_ACTIVITY_TYPE) {
      yield await getMetadataOn(config, target, ctx);
      return;
    }

    yield failed(
      'permanent',
      `an s3 connection does not run '${ctx.activityType}' yet — it reads delimited datasets for Copy and Lookup, and runs Copy · Files as-is, Delete and Get metadata`,
    );
  },
};
