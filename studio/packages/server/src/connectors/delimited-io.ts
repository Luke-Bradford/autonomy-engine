import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import {
  DelimitedParseError,
  delimitedDatasetConfigSchema,
  formatZodIssues,
  parseDelimitedRows,
  type CoercionOptions,
  type DatasetAddress,
  type DatasetKind,
  type FileCompression,
  type StoreIdentityUnavailable,
  DEFAULT_MAX_LIST_ENTRIES,
} from '@autonomy-studio/shared';
import { storeIdentityUnavailableReason } from './store-identity.js';
import { CONFINED_READ_FLAGS, resolveWithinRoots, resolveWithinRootsOrMissing } from './confine.js';
import { DatasetIoError } from './dataset-io-error.js';
import { byName, noWildcardMatch, wildcardPathOf, type WildcardPath } from './file-wildcard.js';
import { classifyFsError, fsConnectionConfigSchema } from './fs-connection.js';
import { wildcardMatcher } from './fs-select.js';
import { walkFolder } from './fs-walk.js';
import { yieldToEventLoop } from './scheduling.js';
import { headerNames, noRowsError, positionalNames, trimTrailingEmpty } from './source-columns.js';
import {
  COPY_BATCH_ROWS,
  DELIMITED_MAX_FIELD_CHARS,
  DELIMITED_MAX_ROW_CHARS,
  FS_STREAM_CHUNK_BYTES,
} from '../limits.js';

/**
 * #996 M7 slice 2 (#1165) — the READER for a `delimited` (CSV) dataset over an
 * `fs` connection: the half of M7 that owns the filesystem.
 *
 * Slice 1 (#1163) built the row GRAMMAR as a pure state machine in
 * `shared/datamove/delimited.ts` — no filesystem, no decoding, no scheduling —
 * and its docblock hands this module a list of obligations by name. This is
 * that list discharged, and the shape is `readSqliteDatasetBatches` /
 * `describeSqliteDatasetColumns` (`sqlite.ts`) deliberately: the two stores
 * differ in how they get bytes and in nothing else the seam can see.
 *
 * ── WHAT THIS OWNS THAT THE GRAMMAR DOES NOT ────────────────────────────────
 *
 * **1. Decoding**, with `{ fatal: true }`. The default `TextDecoder` substitutes
 * U+FFFD for every undecodable byte, so a mis-declared encoding would write
 * replacement characters into the sink and report SUCCESS. Re-measured here on
 * node v25.9.0 rather than inherited: all four declared encodings are accepted;
 * `fatal` throws a `TypeError` on invalid utf-8 and on an odd trailing utf-16le
 * byte; a utf-8 BOM is stripped by the decoder itself EVEN WHEN SPLIT one byte
 * per chunk, so no manual strip is owed. The cover is uneven and saying so is
 * part of the contract: `windows-1252` maps every byte and can never throw, so
 * `fatal` binds mostly on utf-8 — it is the difference between a refusal and
 * silent corruption on the encoding operators actually use, not a guarantee.
 *
 * **2. Naming.** The grammar yields POSITIONAL rows and never names them,
 * because `describeSource` wants bare names and `readBatches` wants records,
 * and a parser that knew which could serve neither. So the header row is
 * consumed HERE (the grammar does not skip it — a reader that forgot would
 * silently drop a data row), and with `header: false` the columns are named
 * POSITIONALLY, never from the dataset's declared `columns`, which §7 is
 * explicit are "deliberately NOT the gate".
 *
 * **3. The ragged-row policy**, which slice 1 deferred here because this is the
 * first layer with a seam to express it in. See {@link bindRow}.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT OWN ─────────────────────────────────────
 *
 * **`nullValue` and `dateFormat` are NOT applied here.** They are
 * `CoercionOptions` (`datamove/coerce.ts`), applied by the pump BEFORE type
 * dispatch so the sentinel reaches a `string` target too, and `pump.ts`'s
 * `coercion` docblock names the reader as the thing that must "read them off
 * the source dataset and pass them here". Applying `nullValue` in the reader
 * would look equivalent and is not, in two ways: `dateFormat` cannot be done
 * here at all (the reader has no target type), splitting a pair §6.2/§6.4 keep
 * together; and `bytesRead` would silently UNDER-count, because `byteSizeOf(null)`
 * is 0 where the string it replaced was charged its UTF-8 length — so §5's
 * "every value the reader materialised" would become false for exactly the
 * fields the operator declared. This reader therefore yields RAW STRINGS.
 * Slice 3 (#1167) discharged the threading: {@link delimitedCoercionFor} is the
 * projection, `CopyIo.sourceCoercion` is the channel it travels through, and
 * `copy.ts` hands the result to `pumpCopyRows`. The derivation lives HERE, next
 * to the schema and the refusal message it shares, so `fs.ts` re-parses nothing
 * and the two cannot word the same failure differently.
 *
 * **The `fs` CONNECTION's `maxBytes` is NOT applied** (`catalog/connection-config.ts`;
 * the dataset config has no such key), and an operator who set it will
 * reasonably expect otherwise, so it is written down. It is `file_read`'s cap
 * on materialising a whole file in memory. This is `file_copy`'s shape — a
 * STREAM, memory-bounded regardless of file size, which is exactly why `doCopy`
 * deliberately carries no `maxBytes` cap either. Capping a streaming source by
 * file size would refuse the large-file copy that streaming exists to allow.
 * Accumulation is bounded instead, by `DELIMITED_MAX_FIELD_CHARS` /
 * `DELIMITED_MAX_ROW_CHARS`, which is the property that actually matters.
 *
 * ── SECURITY (§8) ──────────────────────────────────────────────────────────
 *
 * The path is confined through `resolveWithinRoots` — the ONE hardened
 * implementation, shared, never mirrored — and the file is then opened with
 * `O_NOFOLLOW`, which is what closes the lstat→open race the guard cannot close
 * on its own. Both configs are RE-VALIDATED here: `routes/connections.ts` runs
 * no per-kind validation on write and `connectionConfigAdvisory` is advisory by
 * its own docblock, so "a file-backed dataset must re-validate at dispatch and
 * must not assume the stored connection is well-formed".
 */

/** What one `delimited` dataset read needs to know. */
export interface DelimitedDatasetRead {
  /** The `fs` connection's stored config — RE-PARSED here, never trusted (§8). */
  readonly connectionConfig: Record<string, unknown>;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  /** Rows per yielded batch, and per event-loop yield. Defaults to `COPY_BATCH_ROWS`. */
  readonly batchRows?: number;
  /**
   * Bytes per `read()` syscall. Defaults to `FS_STREAM_CHUNK_BYTES`.
   *
   * A real tuning knob on `batchRows`' precedent, and the one thing a test can
   * turn that the grammar's own suite cannot reach: `shared` already re-runs its
   * whole corpus at ONE CHARACTER per chunk, but those are already-decoded
   * chunks. Only this boundary can put a multi-byte character or a BOM across a
   * DECODER boundary, which is a different failure with a different owner.
   */
  readonly chunkBytes?: number;
  /** Honoured per read chunk AND at batch boundaries (§9/§10). */
  readonly signal?: AbortSignal;
}

/** The parsed `delimited` dataset config — §2.6's eight keys, defaults applied. */
export type DelimitedConfig = ReturnType<typeof delimitedDatasetConfigSchema.parse>;

/**
 * Map any throw to a `DatasetIoError` carrying a real failure `kind`, passing an
 * already-classified one through untouched.
 *
 * `sqlite.ts`'s `storeFailure` with an errno mapper in place of a SQLite-code
 * one. The polarity is the same and it is the load-bearing part: a store that
 * could not be REACHED is `transient` and must never be reported as drift, and
 * anything unrecognised is `permanent`, never blind-retried.
 */
function readFailure(
  err: unknown,
  signal: AbortSignal | undefined,
  context: string,
): DatasetIoError {
  if (err instanceof DatasetIoError) return err;
  if (err instanceof DelimitedParseError) {
    // Every grammar refusal is `permanent` by slice 1's own statement: a
    // malformed document is a fact a retry cannot change. The `code` is carried
    // in `cause` rather than flattened into prose so a later consumer can branch
    // on it without matching on a message.
    return new DatasetIoError('permanent', `${context}: ${err.message}`, { cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new DatasetIoError(classifyFsError(err, signal), `${context}: ${message}`, { cause: err });
}

/**
 * #1404 OR13 — the kind guard and the dataset-config parse, the half of
 * {@link prepareRead} that is the same for every store. `s3.ts` calls it too,
 * so a CSV on S3 is refused in the same words as one on a local disk.
 */
export function delimitedConfigFor(
  datasetKind: DatasetKind,
  datasetConfig: Record<string, unknown>,
): DelimitedConfig {
  if (datasetKind !== 'delimited') {
    throw new DatasetIoError(
      'permanent',
      `the delimited reader reads 'delimited' datasets; this one is '${datasetKind}'`,
    );
  }
  const config = delimitedDatasetConfigSchema.safeParse(datasetConfig);
  if (!config.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid delimited dataset config: ${formatZodIssues(config.error.issues)}`,
    );
  }
  return config.data;
}

/**
 * Validate both configs and confine the path — everything that can be decided
 * before a byte is read.
 *
 * The kind guard is `datasetKind === 'delimited'` and NOT
 * `datasetKindIsImplemented`. Slice 2 needed it that way because `delimited` was
 * not yet in that set; slice 3 (#1167) put it there, and the guard STAYS —
 * `sqlite.ts` moved to this literal shape rather than this moving back to that
 * one. The reason outlives the original: `IMPLEMENTED_DATASET_KINDS` answers
 * "does a reader exist ANYWHERE", and from #1167 on it spans two stores, so a
 * store consulting it would accept a kind it cannot read — and from M11 slice 2
 * (#1215) it spans all four, so the argument is now decisive rather than merely
 * sound. `excel` also lives on an `fs` connection and is READ by `excel-io.ts`;
 * this refuses it BY NAME rather than by trying to parse its config as a CSV's,
 * which is defence in depth behind `fs.ts`'s fork rather than the routing
 * itself. That is why the message names this READER and not the store.
 */
async function prepareRead(
  read: DelimitedDatasetRead,
  // #1743 — the address only: a folder that does not exist yet is the READ's
  // to refuse, as a missing file in a folder that exists already is.
  options: { readonly missingFolderOk?: boolean } = {},
): Promise<{
  readonly path: string;
  readonly config: DelimitedConfig;
  /** #1404 S2 — set when the path's file name is a wildcard; `path` then ends in the pattern. */
  readonly wildcard: WildcardPath | null;
  readonly maxEntries: number;
}> {
  const delimited = delimitedConfigFor(read.datasetKind, read.datasetConfig);
  // Before the path is resolved: a wildcard folder would otherwise be refused as
  // a folder that does not exist.
  const wildcard = wildcardPathOf(delimited.path);
  const cfg = fsConnectionConfigSchema.safeParse(read.connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid fs connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  let confined: Awaited<ReturnType<typeof resolveWithinRoots>>;
  try {
    confined = await (options.missingFolderOk ? resolveWithinRootsOrMissing : resolveWithinRoots)(
      cfg.data.roots,
      delimited.path,
      'fs',
    );
  } catch (err) {
    // `resolveWithinRoots` leaves `realpath` on the target's PARENT unguarded on
    // purpose, so on a read a missing or unreadable directory arrives as a raw
    // errno (on the address only an unreadable one, or one outside the roots). Its
    // docblock says every caller owes this wrapper, and names the one that
    // shipped without it (#1119) as the reason the note exists.
    throw readFailure(err, read.signal, `cannot resolve the delimited file '${delimited.path}'`);
  }
  if (!confined.ok) throw new DatasetIoError('permanent', confined.error);
  return {
    path: confined.path,
    config: delimited,
    wildcard,
    maxEntries: cfg.data.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES,
  };
}

/**
 * #1404 OR13 S2 — one file of a read: its label for every refusal, and its text,
 * opened only when the read reaches it.
 */
export interface DelimitedFile {
  readonly label: string;
  readonly text: () => AsyncIterable<string>;
}

/**
 * The files an `fs` read covers: the one file its path names, or every regular
 * file in the path's folder whose name the wildcard matches, in name order. A
 * link is never followed and a subfolder never read; the folder's entries are
 * capped by the connection's `maxEntries`, as `file_list`'s are.
 */
async function delimitedFilesOf(
  read: DelimitedDatasetRead,
): Promise<{ readonly config: DelimitedConfig; readonly files: readonly DelimitedFile[] }> {
  const { path, config, wildcard, maxEntries } = await prepareRead(read);
  const chunkBytes = chunkBytesFor(read);
  const fileAt = (at: string): DelimitedFile => ({
    label: at,
    text: () => decodedChunks(at, config.encoding, config.compression, chunkBytes, read.signal),
  });
  if (wildcard === null) return { config, files: [fileAt(path)] };

  // The confined path is the canonical folder plus the pattern.
  const folder = dirname(path);
  let walked: Awaited<ReturnType<typeof walkFolder>>;
  try {
    walked = await walkFolder(folder, {
      recursive: false,
      maxEntries,
      matches: wildcardMatcher(wildcard.pattern),
      signal: read.signal ?? new AbortController().signal,
      aborted: 'dataset read aborted',
    });
  } catch (err) {
    throw readFailure(err, read.signal, `cannot list the folder '${folder}'`);
  }
  if (!walked.ok) {
    // The walk fails only with a `failed` event: the entry cap or the abort.
    const { event } = walked;
    throw event.type === 'failed'
      ? new DatasetIoError(event.kind, event.error)
      : new DatasetIoError('permanent', `cannot list the folder '${folder}'`);
  }
  const names = walked.entries
    .filter((entry) => entry.type === 'file')
    .map((entry) => entry.base)
    .sort(byName);
  if (names.length === 0) throw noWildcardMatch(folder, wildcard.pattern);
  return { config, files: names.map((name) => fileAt(join(folder, name))) };
}

/**
 * The file as a stream of DECODED text, opened `O_NOFOLLOW` and closed on every
 * exit — including the early `return` that {@link describeDelimitedDatasetColumns}
 * makes after one row, which reaches this generator's `finally` through the
 * consumer's `.return()`.
 *
 * The abort check is PER CHUNK and not only per batch, which matters more than
 * it looks: the grammar yields nothing until a batch is full, so a file of
 * fewer than `batchRows` rows — or of a few very large ones — would otherwise be
 * read to EOF with no cancellation check at all. `file_copy` checks per chunk
 * for the same reason, and slice 1 authorises exactly this split: "the reader
 * can abort at its chunk source and between batches".
 */
export async function* decodedChunks(
  path: string,
  encoding: string,
  compression: FileCompression,
  chunkBytes: number,
  signal: AbortSignal | undefined,
): AsyncGenerator<string, void, undefined> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(path, CONFINED_READ_FLAGS);
    const st = await fh.stat();
    if (!st.isFile()) {
      // `open` succeeds on a directory, and the read that follows either throws
      // a bare `EISDIR` or reports zero bytes — which would then be indistinguishable
      // from an empty file and reported as "declares no columns". `file_read`
      // refuses this explicitly and so does this.
      throw new DatasetIoError('permanent', `'${path}' is not a regular file`);
    }

    yield* decodeBytes(fileBytes(fh, chunkBytes, signal), path, encoding, compression);
  } finally {
    try {
      await fh?.close();
    } catch {
      // A close failure must never replace the outcome the caller is unwinding
      // with — including the abort path this generator exists to make correct.
    }
  }
}

/**
 * #1404 OR13 — a stream of raw bytes as DECODED text, from any store: inflated
 * first when the dataset says gzip, then decoded under `fatal`. `label` names
 * the file in a refusal.
 */
export async function* decodeBytes(
  bytes: AsyncIterable<Buffer>,
  label: string,
  encoding: string,
  compression: FileCompression,
): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder(encoding, { fatal: true });
  // #1405 — a gzipped file is inflated between the read and the decoder.
  for await (const chunk of compression === 'gzip' ? gunzipped(bytes, label) : bytes) {
    yield decodeOrFail(decoder, encoding, chunk);
  }
  // The flush is not a formality: under `fatal` it is what refuses a file
  // ending mid-multi-byte-sequence, which no `{ stream: true }` call reports.
  yield decodeOrFail(decoder, encoding, undefined);
}

/**
 * The file's bytes, one `read()` at a time, checking the abort before each.
 * Each chunk is a fresh copy, because a consumer downstream of it (the gunzip
 * stream) may still hold the previous one when the next read lands.
 */
async function* fileBytes(
  fh: Awaited<ReturnType<typeof open>>,
  chunkBytes: number,
  signal: AbortSignal | undefined,
): AsyncGenerator<Buffer, void, undefined> {
  const buffer = Buffer.allocUnsafe(chunkBytes);
  for (;;) {
    if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield Buffer.from(buffer.subarray(0, bytesRead));
  }
}

/**
 * #1405 OR14 — `bytes` inflated. A file that is not gzip at all, or one cut
 * short, is a `permanent` refusal naming the file, never a raw zlib code.
 */
export async function* gunzipped(
  bytes: AsyncIterable<Buffer>,
  path: string,
): AsyncGenerator<Buffer, void, undefined> {
  // Fed by `pipeline` and read here. `stream.compose` was the first cut, and a
  // file cut short hung it: the inflate error at the end never reached the
  // reader. Through `pipeline` it destroys the stream this loop reads.
  const gunzip = createGunzip();
  const feeding = pipeline(bytes, gunzip);
  feeding.catch(() => undefined); // its error also ends the loop below
  try {
    for await (const chunk of gunzip) yield chunk as Buffer;
    await feeding;
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && code.startsWith('Z_')) {
      throw new DatasetIoError(
        'permanent',
        `'${path}' is not a whole gzip file — set Compression to None if it is not gzipped`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    gunzip.destroy();
  }
}

/** Decode one chunk, turning `fatal`'s bare `TypeError` into a message that names the encoding. */
function decodeOrFail(
  decoder: TextDecoder,
  encoding: string,
  chunk: Uint8Array | undefined,
): string {
  try {
    return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
  } catch (err) {
    throw new DatasetIoError(
      'permanent',
      `the file is not valid ${encoding} — it may be a different encoding, or not text at all`,
      { cause: err },
    );
  }
}

/**
 * Bind one positional row to the column names — the RAGGED-ROW policy, and the
 * asymmetry is the whole decision.
 *
 * Every name is assigned on every row, so the key set is UNIFORM. That is a
 * contract with the pump, not tidiness: `planColumns` resolves the plan ONCE
 * from the first row's `Object.keys` (`datamove/pump.ts`), so a row that simply
 * omitted its missing keys could change the plan depending on which row arrived
 * first.
 *
 * A SHORT row binds its missing names to `undefined`, which lands on
 * `coerce.ts`'s `absent_value` — a PER-ROW failure counted in `rowsFailed`, or a
 * `null` where the mapping declared `onError: 'null'`. That is #1155's lesson
 * applied: one unusable row must not destroy the whole copy. And it only fires
 * for a column the mapping actually WANTS; a short row missing only unmapped
 * columns copies without comment, which is correct — nothing was going to read
 * them.
 *
 * A row with an extra field THAT CARRIES SOMETHING is refused, and the copy with
 * it. The reader has no per-row error channel — `readBatches` yields rows and
 * the sink's `writeRows` owns the transaction — so the honest options are
 * refuse, or silently discard fields the file contains. Discarding is
 * unrecoverable data loss that nothing would report. The cost is bounded and
 * worth naming: the sink is ONE transaction reporting
 * `partialWritePossible: false`, so a refusal mid-scan costs a wasted read and a
 * provably clean store, never a partial write.
 *
 * An extra EMPTY field is not refused, and the distinction is the whole reason
 * this is not a length check. `1,2,` against a two-column header is a trailing
 * delimiter — the most common spreadsheet-export artifact there is, and it
 * appears on EVERY row of such a file, so refusing it would reject the whole
 * document rather than cost a one-time authoring fix. The refusal exists to stop
 * DATA being discarded, and an empty field is not data; dropping it discards
 * nothing. `1,2,3` is still refused, on the same rule.
 *
 * The message names the FILE and a DATA ROW ORDINAL, never a line number. The grammar's own
 * line counter never crosses the seam, and it would not be the same number
 * anyway — blank lines are skipped, so the two diverge on exactly the files
 * where an operator most needs the number to be right.
 */
function bindRow(
  names: readonly string[],
  cells: readonly string[],
  ordinal: number,
  path: string,
): Record<string, unknown> {
  if (cells.length > names.length) {
    // ONLY the excess is examined. Trimming the row's whole trailing run of
    // empties instead would eat a legitimately empty LAST column — `1,,`
    // against three columns would bind two of them `undefined` and fail rows
    // that are perfectly good.
    const extra = cells.slice(names.length);
    if (extra.some((cell) => cell !== '')) {
      throw new DatasetIoError(
        'permanent',
        `'${path}' data row ${ordinal} carries ${cells.length} fields but the source has ` +
          `${names.length} columns — the extra fields have no column to be written to`,
      );
    }
  }
  const row: Record<string, unknown> = {};
  for (let index = 0; index < names.length; index += 1) {
    // A short row leaves `undefined` here ON PURPOSE, and the key still exists.
    row[names[index]!] = cells[index];
  }
  return row;
}

/**
 * The grammar's options, built ONCE from the dataset config so the read and the
 * describe cannot parse the same file by different rules — a describe that
 * disagreed with the scan about a delimiter would gate on columns the copy then
 * never sees.
 *
 * `batchRows` is deliberately NOT defaulted here: slice 1 refuses a default in
 * the grammar because `COPY_BATCH_ROWS` lives in the server's `limits.ts` and a
 * second copy of it could drift. The callers pass it, for the same reason.
 * Validating it is the grammar's job too — it throws `invalid_batch_rows`, which
 * `readFailure` maps to `permanent`.
 */
function parseOptionsFor(
  config: DelimitedConfig,
  batchRows: number,
): Parameters<typeof parseDelimitedRows>[1] {
  return {
    delimiter: config.delimiter,
    quote: config.quote,
    ...(config.escape === undefined ? {} : { escape: config.escape }),
    batchRows,
    maxFieldChars: DELIMITED_MAX_FIELD_CHARS,
    maxRowChars: DELIMITED_MAX_ROW_CHARS,
  };
}

/** The column names for a file's first row, under either header mode. */
function namesFrom(header: boolean, firstRow: readonly string[], path: string): readonly string[] {
  return header
    ? headerNames(firstRow, `'${path}'`)
    : positionalNames(trimTrailingEmpty(firstRow).length);
}

function chunkBytesFor(read: DelimitedDatasetRead): number {
  const chunkBytes = read.chunkBytes ?? FS_STREAM_CHUNK_BYTES;
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new DatasetIoError(
      'permanent',
      `chunkBytes must be a positive integer, got ${chunkBytes}`,
    );
  }
  return chunkBytes;
}

/**
 * Stream a `delimited` dataset out of an `fs` store in bounded batches
 * to the event loop between them (§9's batch-yield).
 *
 * A file with a header row and NO data rows succeeds over zero rows — that is
 * the well-formed empty source, and it is distinct from a file with no rows at
 * all, which cannot say what its columns are and is refused.
 */
export async function* readDelimitedDatasetBatches(
  read: DelimitedDatasetRead,
): AsyncGenerator<Record<string, unknown>[], void, undefined> {
  const { config, files } = await delimitedFilesOf(read);
  // Before the handle, matching `readSqliteDatasetBatches`, which checks after
  // confinement and before it opens the store. An already-cancelled read should
  // not pay for an `open` + `stat` — cheap locally, not cheap on a wedged mount.
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
  yield* readDelimitedFilesFrom(files, config, read.batchRows ?? COPY_BATCH_ROWS, read.signal);
}

/**
 * #1404 OR13 S2 — {@link readDelimitedRowsFrom} over each file in turn, as one
 * source. Each file is parsed on its own (its own header, its own gzip stream),
 * and every file after the first must name the same columns in the same order:
 * rows bound to other names would land in the wrong sink columns.
 */
export async function* readDelimitedFilesFrom(
  files: readonly DelimitedFile[],
  config: DelimitedConfig,
  batchRows: number,
  signal: AbortSignal | undefined,
): AsyncGenerator<Record<string, unknown>[], void, undefined> {
  let first: { readonly label: string; readonly names: readonly string[] } | undefined;
  for (const file of files) {
    yield* readDelimitedRowsFrom(file.text(), file.label, config, batchRows, signal, (names) => {
      if (first === undefined) {
        first = { label: file.label, names };
        return;
      }
      if (names.length === first.names.length && names.every((n, i) => n === first!.names[i])) {
        return;
      }
      throw new DatasetIoError(
        'permanent',
        `'${file.label}' has the columns (${names.join(', ')}), but '${first.label}' has ` +
          `(${first.names.join(', ')}) — every file a wildcard matches must have the same columns`,
      );
    });
  }
}

/**
 * #1404 OR13 — the row loop of {@link readDelimitedDatasetBatches}, over decoded
 * text from any store. `label` names the file in every refusal; the store
 * builds `text` with {@link decodeBytes} (or `decodedChunks` for a local file).
 */
export async function* readDelimitedRowsFrom(
  text: AsyncIterable<string>,
  label: string,
  config: DelimitedConfig,
  batchRows: number,
  signal: AbortSignal | undefined,
  /** #1404 S2 — called once with the file's column names, before any row; may throw. */
  onNames?: (names: readonly string[]) => void,
): AsyncGenerator<Record<string, unknown>[], void, undefined> {
  const path = label;
  let names: readonly string[] | undefined;
  let ordinal = 0;
  let first = true;
  try {
    for await (const rawBatch of parseDelimitedRows(text, parseOptionsFor(config, batchRows))) {
      if (rawBatch.length === 0) continue;
      let cellRows: readonly string[][] = rawBatch;
      if (names === undefined) {
        names = namesFrom(config.header, rawBatch[0]!, path);
        onNames?.(names);
        if (config.header) cellRows = rawBatch.slice(1);
      }
      if (cellRows.length === 0) continue;

      // Cancellation and the yield are BOTH at the batch boundary (§9, §10) —
      // the abort unconditionally, the yield only between batches, so a copy
      // does not pay a macrotask before it has produced anything.
      if (!first) await yieldToEventLoop();
      if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
      first = false;

      const bound = names;
      yield cellRows.map((cells) => {
        ordinal += 1;
        return bindRow(bound, cells, ordinal, path);
      });
    }
  } catch (err) {
    throw readFailure(err, signal, `the delimited source '${path}' could not be read`);
  }
  if (names === undefined) throw noRowsError(`'${path}'`, config.header);
}

/**
 * #1148 M6 (§7) — the source's ACTUAL column names, for the drift gate that runs
 * BEFORE the first row moves.
 *
 * §7's as-built block names this implementation by anticipation: "`Statement.columns()`
 * for `sqlite`; M7's `delimited` implements it from the CSV header row". Slice 1
 * specified the mechanism too, and it is why there is no separate header entry
 * point to keep in step: take the FIRST ROW of the first batch at `batchRows: 1`
 * and return. The same `namesFrom` derives them here and in the read, so the
 * duplicate- and empty-name refusals fire identically at the gate and at the
 * scan — which matters, because a describe that collapsed and a read that
 * refused would fail LATE instead of at the gate that exists to be early.
 *
 * THE ONE HONEST EXCEPTION to "without reading a row": with `header: false` the
 * width can only be learnt from a row, so one is read. Nothing is copied from
 * it, but the file IS touched, and pretending otherwise would be the kind of
 * quiet exception that makes a gate's guarantee untrue exactly where it matters.
 */
export async function describeDelimitedDatasetColumns(
  read: DelimitedDatasetRead,
): Promise<readonly string[]> {
  // A wildcard's columns are its first file's; the read refuses a later file
  // that differs.
  const { config, files } = await delimitedFilesOf(read);
  const first = files[0]!;
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset describe aborted');
  return describeDelimitedColumnsFrom(first.text(), first.label, config, read.signal);
}

/** #1404 OR13 — {@link describeDelimitedDatasetColumns} over decoded text from any store. */
export async function describeDelimitedColumnsFrom(
  text: AsyncIterable<string>,
  label: string,
  config: DelimitedConfig,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  try {
    for await (const rawBatch of parseDelimitedRows(text, parseOptionsFor(config, 1))) {
      if (rawBatch.length === 0) continue;
      return namesFrom(config.header, rawBatch[0]!, label);
    }
  } catch (err) {
    throw readFailure(err, signal, `the delimited source '${label}' could not be described`);
  }
  throw noRowsError(`'${label}'`, config.header);
}

/**
 * #996 M7 slice 3 (#1167, spec §2.1) — where a `delimited` dataset PHYSICALLY
 * is, so a dispatch can RECORD it and the self-copy gate can compare it.
 *
 * `resolveSqliteDatasetAddress`'s shape with the file as the object, and the
 * redundancy is deliberate rather than a placeholder: `store` and `object` are
 * BOTH the confined path, because for a flat file the store and the object are
 * the same physical thing. `object` must not be `null` — `sameDatasetAddress`
 * states that "a `null` object never matches, not even another `null`", so a
 * null here would make a CSV copied onto itself unrefusable the day a writer
 * exists.
 *
 * TWO SHAPES WERE REJECTED, recorded so neither is rediscovered as an
 * improvement. Directory-as-store (`store` = the containing dir, `object` = the
 * basename) reintroduces M6 slice B's case-alias hole exactly: on APFS
 * `/d/Data.csv` and `/d/data.csv` are one inode and two basenames, so the gate
 * would wave through the pair it exists to refuse. A CONSTANT `object` is a
 * value nobody established, which §2.1 refuses.
 *
 * THE PATH IS NOT FOLDED, unlike sqlite's `schema.table`: SQL identifiers are
 * case-insensitive and filesystem paths are not, so folding would call two
 * genuinely different files one address on a case-SENSITIVE volume. The
 * case-alias defence is `storeIdentity` instead.
 *
 * TWO RESIDUALS, stated because everything around them states theirs. (1) The
 * `object` half carries no case-alias defence of its own: two `fs` addresses
 * differing only in the spelling of one path component compare `sameStore` via
 * `dev:ino` and then MISS on `object`, so they are not refused. #1405's file
 * writer made it reachable, and it is harmless there: the writer never writes in
 * place. Overwrite renames a new file over the old one while the reader holds
 * its own handle on the old one, so the reader still sees every old row; Append
 * refuses a file that is already there.
 * (2) `sameDatasetAddress` short-circuits on `kind`, so an `fs` source and a
 * `sqlite` sink are never compared at all; a sqlite connection whose `path` IS
 * the CSV is not caught here. That one is harmless in fact rather than in
 * principle: better-sqlite3 refuses a CSV as a database on its first statement,
 * so the copy fails with a message about the store.
 *
 * #1743 — a file in a folder that does not exist yet has an address too (the
 * would-be canonical path, `null` identity), as a missing file in a folder that
 * exists always had: the pre-flight is not where "it is not there" is decided.
 * Get metadata answers `exists: false` for it or waits for it, and a read of it
 * fails at the read. A missing folder outside the roots is still refused.
 *
 * A `stat` failure yields `null` UNIFORMLY across errno, on
 * `resolveSqliteDatasetAddress`'s argument: every way it can fail leaves the
 * READ unable to proceed anyway (`stat` needs what `open` needs), so the
 * degraded comparison cannot admit a copy that would otherwise be refused, and
 * an unidentifiable store must never become a `permanent` refusal.
 */
export async function resolveDelimitedDatasetAddress(args: {
  readonly connectionConfig: Record<string, unknown>;
  readonly dataset: { readonly kind: DatasetKind; readonly config: Record<string, unknown> };
}): Promise<DatasetAddress> {
  // Through `prepareRead`, not beside it: the kind guard, both config parses and
  // the confinement are the same facts the read needs, and a second copy of them
  // here is a second place for the address and the read to disagree about which
  // file they mean. Nothing is opened — §2.1's "a pure read".
  const { path } = await prepareRead(
    {
      connectionConfig: args.connectionConfig,
      datasetKind: args.dataset.kind,
      datasetConfig: args.dataset.config,
    },
    { missingFolderOk: true },
  );

  let storeIdentity: string | null = null;
  let storeIdentityUnavailable: StoreIdentityUnavailable | undefined;
  try {
    const stats = await stat(path);
    storeIdentity = `${stats.dev}:${stats.ino}`;
  } catch (err) {
    // #1202 — the null is explained by a fixed code, never by the errno text.
    storeIdentityUnavailable = storeIdentityUnavailableReason(err);
    // Unidentifiable — recorded as such, never a refusal and never a FALSE
    // identity. See the docblock's uniform-across-errno argument.
  }

  return {
    kind: 'fs',
    store: path,
    storeIdentity,
    ...(storeIdentityUnavailable === undefined ? {} : { storeIdentityUnavailable }),
    object: path,
  };
}

/**
 * §6.4's format facts as the pump wants them, projected off a `delimited`
 * dataset's own config — the `CopyIo.sourceCoercion` half of the wiring.
 *
 * IT LIVES HERE, beside the schema it parses and the refusal it words, rather
 * than in `fs.ts` where it is called. `fs.ts` would otherwise re-import
 * `delimitedDatasetConfigSchema` and hand-write the same "invalid delimited
 * dataset config" sentence, which is two places for one message to drift.
 *
 * A PARSE FAILURE THROWS rather than degrading to `{}`, and the polarity is
 * worth stating even though it is nearly unreachable: by the time this runs,
 * `describeSource` has already parsed the same config through `prepareRead` and
 * thrown the same message, so the only path here is a mapping so empty that the
 * describe was skipped — which `pumpCopyRows` refuses on its own. It throws
 * anyway because the alternative is the fail-open one: `{}` would run the copy
 * with the operator's declared sentinel silently doing nothing, which is exactly
 * what the REQUIRED channel exists to prevent.
 *
 * Only the DECLARED keys are returned. `exactOptionalPropertyTypes` is on, so an
 * absent `nullValue` must be an absent PROPERTY and not `undefined` — and the
 * distinction is load-bearing downstream: `coerceValue` tests
 * `opts.nullValue !== undefined`, and `''` is a meaningful declaration.
 */
export function delimitedCoercionFor(datasetConfig: Record<string, unknown>): CoercionOptions {
  const parsed = delimitedDatasetConfigSchema.safeParse(datasetConfig);
  if (!parsed.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid delimited dataset config: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  const { nullValue, dateFormat } = parsed.data;
  return {
    ...(nullValue === undefined ? {} : { nullValue }),
    ...(dateFormat === undefined ? {} : { dateFormat }),
  };
}
