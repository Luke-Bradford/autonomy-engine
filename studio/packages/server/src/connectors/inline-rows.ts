import { inlineRowsOf, type CopyPumpMappingEntry } from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { yieldToEventLoop } from './scheduling.js';
import type { SourceIo } from './source-io.js';
import type { ResolvedDataset } from './types.js';
import { COPY_BATCH_ROWS } from '../limits.js';

/**
 * #1600 OR41 C2b — a rows Copy's reader for Inline rows (catalogue §4.1's Inline
 * source): the rows the node itself carries, a JSON array of objects, already
 * resolved and checked at dispatch (`resolveInlineSource`). It reads no store,
 * so `copy.ts` puts it in place of the source store's reader whatever store the
 * node's source end binds; the sink half is untouched.
 *
 * Columns are every key any row has, in the order they first appear, and a row
 * that leaves a key out reads it as null, as ADF reads a missing JSON property
 * (a JSON file's first record names its columns instead, `json-io.ts`). An
 * object or array value reaches the sink as its JSON text, as a JSON file's
 * does (`json-io.ts`). No partitioned or incremental read: neither member is
 * given, so `copy.ts` refuses Dynamic range and Load Incremental here as it
 * does on any source without them.
 */
export function inlineRowsSource(mapping: readonly Pick<CopyPumpMappingEntry, 'source'>[]): Pick<
  SourceIo,
  'readBatches' | 'sourceCoercion'
> & {
  readonly describeSource: (args: { readonly dataset: ResolvedDataset }) => Promise<string[]>;
} {
  return {
    // JSON values carry their own types; there is no null text or date format
    // to declare.
    sourceCoercion: () => ({}),
    describeSource: ({ dataset }) => {
      const rows = rowsOf(dataset);
      // No rows name no columns, and none can be missing from nothing read: the
      // mapping's own source names stand, so an empty array copies zero rows
      // rather than failing the drift gate.
      if (rows.length === 0) {
        return Promise.resolve(
          mapping.flatMap((row) => (row.source === undefined ? [] : [row.source])),
        );
      }
      return Promise.resolve(columnsOf(rows));
    },
    readBatches: ({ dataset, signal, batchRows }) => batches(dataset, signal, batchRows),
  };
}

function rowsOf(dataset: ResolvedDataset): readonly Record<string, unknown>[] {
  const read = inlineRowsOf(dataset.config['content']);
  if ('error' in read) throw new DatasetIoError('permanent', `the inline rows: ${read.error}`);
  return read.rows;
}

function columnsOf(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) seen.add(key);
  return [...seen];
}

function cellOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
}

async function* batches(
  dataset: ResolvedDataset,
  signal: AbortSignal | undefined,
  batchRows: number | undefined,
): AsyncGenerator<Record<string, unknown>[], void, undefined> {
  const rows = rowsOf(dataset);
  const names = columnsOf(rows);
  const size = batchRows ?? COPY_BATCH_ROWS;
  for (let start = 0; start < rows.length; start += size) {
    if (start > 0) await yieldToEventLoop();
    if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
    yield rows.slice(start, start + size).map((row) => {
      const out: Record<string, unknown> = {};
      for (const name of names) out[name] = Object.hasOwn(row, name) ? cellOf(row[name]) : null;
      return out;
    });
  }
}
