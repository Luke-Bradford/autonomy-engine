import {
  COPY_ACTIVITY_TYPE,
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
  readDelimitedRowsFrom,
} from './delimited-io.js';
import { runLookupActivity } from './lookup.js';
import {
  s3ObjectBytes,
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
 * Not in this slice, and refused rather than half-done: writing (S3 is not a
 * sink store; `writable` is stored and not yet read), the file activities, the
 * other file formats, and wildcard or folder paths.
 */

/** The dataset kinds an `s3` connection reads in this slice. */
export const S3_DATASET_KINDS: readonly DatasetKind[] = ['delimited'];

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
  const key = s3ObjectKey(config.prefix, delimited.path);
  if (!key.ok) throw new DatasetIoError('permanent', key.error);
  return { key: key.key, delimited, label: `s3://${config.bucket}/${key.key}` };
}

/** The decoded text of one object, inflated when the dataset says gzip. */
function textOf(
  target: S3Target,
  object: ReturnType<typeof objectOf>,
  signal: AbortSignal | undefined,
): AsyncIterable<string> {
  return decodeBytes(
    s3ObjectBytes(target, object.key, signal),
    object.label,
    object.delimited.encoding,
    object.delimited.compression,
  );
}

/** The SourceIo for one dispatch: config and secret already checked. */
function sourceFor(config: S3ConnectionConfig, target: S3Target): SourceIo {
  return {
    sourceCoercion: (dataset) => delimitedCoercionFor(dataset.config),
    readBatches: ({ dataset, signal, batchRows }) => {
      const object = objectOf(config, dataset);
      return readDelimitedRowsFrom(
        textOf(target, object, signal),
        object.label,
        object.delimited,
        batchRows ?? COPY_BATCH_ROWS,
        signal,
      );
    },
  };
}

export const s3Adapter: ConnectorAdapter = {
  kind: 's3',
  configSchema: s3ConnectionConfigSchema,

  // Where the dataset is, for the run record and the self-copy gate. No request
  // is sent: S3 has no inode, and the bucket plus key is the identity. S3 is
  // not a sink in this slice, so the gate never compares two S3 ends yet.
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
          const object = objectOf(config, dataset);
          return describeDelimitedColumnsFrom(
            textOf(target, object, signal),
            object.label,
            object.delimited,
            signal,
          );
        },
        writeRows: ({ batches, ...args }) =>
          writeRowsToSink({ ...args, sinkSecret: sinkSecret ?? null }, batches),
      });
      return;
    }

    if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
      yield* runLookupActivity(ctx, source);
      return;
    }

    yield failed(
      'permanent',
      `an s3 connection does not run '${ctx.activityType}' yet — it reads delimited datasets for Copy and Lookup`,
    );
  },
};
