import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { azureBlobConnectionConfigSchema, formatZodIssues } from '@autonomy-studio/shared';
import {
  AZURE_BLOB_DATASET_KINDS,
  AZURE_BLOB_EXISTS,
  azureBlobExists,
  azureBlobName,
  azureBlobTargetFrom,
  azureBlobUpload,
} from './azure-blob-client.js';
import { DatasetIoError } from './dataset-io-error.js';
import {
  appendExistsRefusal,
  encoderFor,
  refuseFileSinkWrite,
  type FileSinkWrite,
} from './file-sink.js';
import { wildcardPathOf } from './file-wildcard.js';
import type { SinkValue } from './sqlite-sink.js';

/**
 * #1404 OR13 S4b — an Azure blob as a copy sink: the rows a copy moves, written
 * as a delimited file into an `azure_blob` connection, gzipped if the dataset
 * says so. It is `s3-sink.ts` for Azure, and holds to the same rules.
 *
 * The rows are encoded by the SAME writer an `fs` file sink uses
 * (`file-sink.ts`), so a CSV in a container and a CSV on a disk hold the same
 * bytes, and the same writes are refused in the same words.
 *
 * ATOMIC, as the file sink is: `azureBlobUpload` makes the blob appear whole
 * or not at all, so a copy that fails part-way leaves the old blob (or none).
 *
 * WRITE BEHAVIOUR, as for a file:
 * - **Overwrite** and **Truncate then insert** replace the blob.
 * - **Append** writes a NEW blob and refuses one already there: a HEAD before
 *   the rows are read, so the refusal comes first, and a conditional write
 *   (`If-None-Match: *`), so a blob that appears meanwhile is not replaced.
 * - **Upsert** and a Pre-copy script are refused.
 *
 * The sink connection must allow writes (`writable`, fail-closed), and the
 * name is confined under its prefix by `azureBlobName`, re-validated here (§8).
 * A wildcard names many blobs, so a sink path holding one is refused.
 */

/** What one blob write needs: a file write, plus the sink's credential. */
export interface AzureBlobSinkWrite extends FileSinkWrite {
  /** The SINK connection's account key or SAS token; never in an error or an event. */
  readonly secret: string | null;
}

/**
 * Write `batches` into the dataset's blob. Resolves with the rows written;
 * throws a `DatasetIoError` carrying a real failure kind otherwise.
 */
export async function writeAzureBlobDatasetRows(
  write: AzureBlobSinkWrite,
  batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
): Promise<{ readonly rowsWritten: number }> {
  if (!AZURE_BLOB_DATASET_KINDS.includes(write.datasetKind)) {
    throw new DatasetIoError(
      'permanent',
      `a copy writes ${AZURE_BLOB_DATASET_KINDS.map((k) => `'${k}'`).join(', ')} files on an azure_blob connection; this sink dataset is '${write.datasetKind}'`,
    );
  }
  const { encoder, compression } = encoderFor(write);
  const parsed = azureBlobConnectionConfigSchema.safeParse(write.connectionConfig);
  if (!parsed.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid azure_blob sink connection config: ${formatZodIssues(parsed.error.issues)}`,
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
      'the azure_blob sink connection has no secret — bind the account key, the SAS token or the client secret as the connection secret',
    );
  }

  const requested = String(write.datasetConfig['path']);
  if (wildcardPathOf(requested) !== null) {
    throw new DatasetIoError(
      'permanent',
      `a sink path names one blob, and '${requested}' holds a wildcard; name the file, with \${} in the dataset's parameters for one per run`,
    );
  }
  const name = azureBlobName(config.prefix, requested);
  if (!name.ok) throw new DatasetIoError('permanent', name.error);

  const { signal } = write;
  if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
  const target = azureBlobTargetFrom(config, write.secret);
  const append = write.mode === 'append';
  if (append && (await azureBlobExists(target, name.key, signal))) {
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
    azureBlobUpload(target, name.key, chunks, {
      ifNoneMatch: append,
      signal,
      beforeCommit: () => {
        const unverified = write.verifyBeforeCommit?.(rowsWritten) ?? null;
        if (unverified !== null) throw new DatasetIoError('permanent', unverified);
      },
    });

  let result: Awaited<ReturnType<typeof azureBlobUpload>>;
  try {
    if (compression === 'gzip') {
      let answer: Awaited<ReturnType<typeof azureBlobUpload>> | undefined;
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
      `the sink blob '${requested}' could not be written: ${message}`,
      { cause: err },
    );
  }
  if (result === AZURE_BLOB_EXISTS) throw appendExistsRefusal(requested);
  return { rowsWritten };
}
