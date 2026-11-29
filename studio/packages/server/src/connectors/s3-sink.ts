import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { formatZodIssues, s3ConnectionConfigSchema } from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import {
  appendExistsRefusal,
  encoderFor,
  refuseFileSinkWrite,
  type FileSinkWrite,
} from './file-sink.js';
import { wildcardPathOf } from './file-wildcard.js';
import {
  S3_DATASET_KINDS,
  S3_OBJECT_EXISTS,
  s3ObjectExists,
  s3ObjectKey,
  s3TargetFrom,
  s3Upload,
} from './s3-client.js';
import type { SinkValue } from './sqlite-sink.js';

/**
 * #1404 OR13 S3a — an S3 object as a copy sink: the rows a copy moves, written
 * as a delimited file into an `s3` connection, gzipped if the dataset says so.
 *
 * The rows are encoded by the SAME writer an `fs` file sink uses
 * (`file-sink.ts`), so a CSV on S3 and a CSV on a disk hold the same bytes, and
 * the same writes are refused in the same words.
 *
 * ATOMIC, as the file sink is: `s3Upload` makes the object appear whole or not
 * at all, so a copy that fails part-way leaves the old object (or none).
 *
 * WRITE BEHAVIOUR, as for a file:
 * - **Overwrite** and **Truncate then insert** replace the object.
 * - **Append** writes a NEW object and refuses one already there: a HEAD before
 *   the rows are read, so the refusal comes first, and a conditional write
 *   (`If-None-Match: *`), so an object that appears meanwhile is not replaced
 *   on a store that honours it (AWS does).
 * - **Upsert** and a Pre-copy script are refused.
 *
 * The sink connection must allow writes (`writable`, fail-closed), and the key
 * is confined under its prefix by `s3ObjectKey`, re-validated here (§8). A
 * wildcard names many objects, so a sink path holding one is refused.
 */

/** What one S3 object write needs: a file write, plus the sink's credential. */
export interface S3SinkWrite extends FileSinkWrite {
  /** The SINK connection's secret access key; never in an error or an event. */
  readonly secret: string | null;
}

/**
 * Write `batches` into the dataset's object. Resolves with the rows written;
 * throws a `DatasetIoError` carrying a real failure kind otherwise.
 */
export async function writeS3DatasetRows(
  write: S3SinkWrite,
  batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
): Promise<{ readonly rowsWritten: number }> {
  if (!S3_DATASET_KINDS.includes(write.datasetKind)) {
    throw new DatasetIoError(
      'permanent',
      `a copy writes ${S3_DATASET_KINDS.map((k) => `'${k}'`).join(', ')} files on an s3 connection; this sink dataset is '${write.datasetKind}'`,
    );
  }
  const { encoder, compression } = encoderFor(write);
  const parsed = s3ConnectionConfigSchema.safeParse(write.connectionConfig);
  if (!parsed.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid s3 sink connection config: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  const config = parsed.data;
  if (config.writable !== true) {
    throw new DatasetIoError(
      'permanent',
      'the sink connection does not allow writes; turn on Allow writes on that connection',
    );
  }
  refuseFileSinkWrite(write);
  if (write.secret === null || write.secret === '') {
    throw new DatasetIoError(
      'permanent',
      'the s3 sink connection has no secret — bind the secret access key as the connection secret',
    );
  }

  const requested = String(write.datasetConfig['path']);
  if (wildcardPathOf(requested) !== null) {
    throw new DatasetIoError(
      'permanent',
      `a sink path names one object, and '${requested}' holds a wildcard; name the file, with \${} in the dataset's parameters for one per run`,
    );
  }
  const key = s3ObjectKey(config.prefix, requested);
  if (!key.ok) throw new DatasetIoError('permanent', key.error);

  const { signal } = write;
  if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
  const target = s3TargetFrom(config, write.secret);
  const append = write.mode === 'append';
  if (append && (await s3ObjectExists(target, key.key, signal))) {
    throw appendExistsRefusal(requested);
  }

  let rowsWritten = 0;
  const bytes = encoder(
    batches,
    (rows) => {
      rowsWritten = rows;
      write.onBatch(rows);
    },
    signal,
  );
  const upload = (chunks: AsyncIterable<Buffer>) =>
    s3Upload(target, key.key, chunks, {
      ifNoneMatch: append,
      signal,
      beforeCommit: () => {
        const unverified = write.verifyBeforeCommit?.(rowsWritten) ?? null;
        if (unverified !== null) throw new DatasetIoError('permanent', unverified);
      },
    });

  let result: Awaited<ReturnType<typeof s3Upload>>;
  try {
    if (compression === 'gzip') {
      let answer: Awaited<ReturnType<typeof s3Upload>> | undefined;
      await pipeline(Readable.from(bytes), createGzip(), async (gzipped: AsyncIterable<Buffer>) => {
        answer = await upload(gzipped);
      });
      result = answer!;
    } else {
      result = await upload(bytes);
    }
  } catch (err) {
    if (err instanceof DatasetIoError) throw err;
    if (signal?.aborted) {
      throw new DatasetIoError('cancelled', 'dataset write aborted', { cause: err });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new DatasetIoError(
      'permanent',
      `the sink object '${requested}' could not be written: ${message}`,
      { cause: err },
    );
  }
  if (result === S3_OBJECT_EXISTS) throw appendExistsRefusal(requested);
  return { rowsWritten };
}
