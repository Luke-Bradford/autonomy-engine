import {
  COPY_ACTIVITY_TYPE,
  DEFAULT_MAX_LIST_ENTRIES,
  LOOKUP_ACTIVITY_TYPE,
  formatZodIssues,
  gcsConnectionConfigSchema,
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
import {
  GCS_DATASET_KINDS,
  GCS_DEFAULT_ENDPOINT,
  gcsBytes,
  gcsLabel,
  gcsListFolder,
  gcsObjectName,
  gcsProbe,
  gcsTargetFrom,
  type GcsConnectionConfig,
  type GcsTarget,
} from './gcs-client.js';
import { runLookupActivity } from './lookup.js';
import type { SourceIo } from './source-io.js';
import type { ActivityContext, ActivityEvent, ConnectorAdapter } from './types.js';
import { COPY_BATCH_ROWS } from '../limits.js';

/**
 * #1404 OR13 S5a — the `gcs` connector: a Google Cloud Storage bucket as the
 * SOURCE store of a rows Copy and a Lookup, for `delimited` datasets.
 *
 * It reads through the SAME delimited parser `fs`, `s3` and `azure_blob` do,
 * so a CSV here and the same CSV on a disk yield the same rows and are refused
 * in the same words. Only how the bytes arrive differs (`gcs-client.ts`). A
 * path whose file name is a wildcard (`in/2026/*.csv`) reads every object
 * directly in that folder the name matches, in name order, as one source.
 *
 * Not yet, and refused rather than half-done: writing (a Copy sink), Delete,
 * Get metadata, Copy · Files as-is and the other file formats. Each is a later
 * slice of #1404.
 */

function parseConfig(config: Record<string, unknown>): GcsConnectionConfig {
  const cfg = gcsConnectionConfigSchema.safeParse(config);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid gcs connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  return cfg.data;
}

const NO_SECRET =
  "this gcs connection has no secret — bind the service account's JSON key file as the connection secret";

function requireSecret(secret: string | null): string {
  if (secret === null || secret === '') throw new DatasetIoError('permanent', NO_SECRET);
  return secret;
}

/** The dataset's object, confined under the prefix, and its parsed config. */
function objectOf(
  config: GcsConnectionConfig,
  dataset: { readonly kind: DatasetKind; readonly config: Record<string, unknown> },
) {
  if (!GCS_DATASET_KINDS.includes(dataset.kind)) {
    throw new DatasetIoError(
      'permanent',
      `a gcs connection reads ${GCS_DATASET_KINDS.map((k) => `'${k}'`).join(', ')} datasets; this one is '${dataset.kind}'`,
    );
  }
  const delimited = delimitedConfigFor(dataset.kind, dataset.config);
  // A wildcard folder is refused here, before any request.
  const wildcard = wildcardPathOf(delimited.path);
  const name = gcsObjectName(config.prefix, delimited.path);
  if (!name.ok) throw new DatasetIoError('permanent', name.error);
  return { name: name.key, delimited, wildcard };
}

/**
 * The objects a read covers: the one its name names, or every object directly
 * in the name's folder whose file name the wildcard matches, in name order.
 * Each one's text is inflated when the dataset says gzip, and fetched only
 * when reached.
 */
async function filesOf(
  target: GcsTarget,
  object: ReturnType<typeof objectOf>,
  signal: AbortSignal | undefined,
): Promise<readonly DelimitedFile[]> {
  const { encoding, compression } = object.delimited;
  const fileAt = (name: string): DelimitedFile => {
    const label = gcsLabel(target, name);
    return {
      label,
      text: () => decodeBytes(gcsBytes(target, name, signal), label, encoding, compression),
    };
  };
  if (object.wildcard === null) return [fileAt(object.name)];

  const { pattern } = object.wildcard;
  // The name ends in the pattern, so its folder is the rest: `''` or `…/`.
  const folder = object.name.slice(0, object.name.length - pattern.length);
  const matches = wildcardMatcher(pattern);
  const names = await gcsListFolder(target, folder, {
    maxEntries: DEFAULT_MAX_LIST_ENTRIES,
    signal,
  });
  const matched = names.filter((name) => matches(name.slice(folder.length))).sort(byName);
  if (matched.length === 0) throw noWildcardMatch(gcsLabel(target, folder), pattern);
  return matched.map(fileAt);
}

/** The SourceIo for one dispatch: config and secret already checked. */
function sourceFor(config: GcsConnectionConfig, target: GcsTarget): SourceIo {
  return {
    sourceCoercion: (dataset) => delimitedCoercionFor(dataset.config),
    async *readBatches({ dataset, signal, batchRows }) {
      const object = objectOf(config, dataset);
      const files = await filesOf(target, object, signal);
      yield* readDelimitedFilesFrom(files, object.delimited, batchRows ?? COPY_BATCH_ROWS, signal);
    },
  };
}

export const gcsAdapter: ConnectorAdapter = {
  kind: 'gcs',
  configSchema: gcsConnectionConfigSchema,

  // Where the dataset is, for the run record and the self-copy gate. No request
  // is sent: the endpoint, bucket and name are the identity.
  async resolveDatasetAddress({ connectionConfig, dataset }): Promise<DatasetAddress> {
    const config = parseConfig(connectionConfig);
    const object = objectOf(config, dataset);
    const host = (config.endpoint ?? GCS_DEFAULT_ENDPOINT).replace(/^https?:\/\//, '');
    const store = `${host.replace(/\/$/, '')}/${config.bucket}`;
    return { kind: 'gcs', store, storeIdentity: null, object: object.name };
  },

  async testConnection(config, secret) {
    const cfg = gcsConnectionConfigSchema.safeParse(config);
    if (!cfg.success) {
      return {
        ok: false,
        error: `invalid gcs connection config: ${formatZodIssues(cfg.error.issues)}`,
      };
    }
    if (secret === null || secret === '') return { ok: false, error: NO_SECRET };
    try {
      await gcsProbe(gcsTargetFrom(cfg.data, secret), cfg.data.prefix, undefined);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, probed: 'liveness' };
  },

  async *runActivity(
    ctx: ActivityContext,
    secret: string | null,
    _secretFields?: Readonly<Record<string, string>>,
    // The SINK's credential: a gcs source writing into a postgres sink needs
    // it. Never placed in `ctx` or an event.
    sinkSecret?: string | null,
  ): AsyncIterable<ActivityEvent> {
    let config: GcsConnectionConfig;
    let target: GcsTarget;
    try {
      config = parseConfig(ctx.connectionConfig);
      target = gcsTargetFrom(config, requireSecret(secret));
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

    if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
      yield* runLookupActivity(ctx, source);
      return;
    }

    yield failed(
      'permanent',
      `a gcs connection does not run '${ctx.activityType}' yet — it reads delimited datasets for Copy and Lookup`,
    );
  },
};
