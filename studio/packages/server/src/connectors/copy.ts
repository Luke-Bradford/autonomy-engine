import {
  checkSourceDrift,
  copyDispatchInputSchema,
  copyMeasure,
  COPY_PROGRESS_OUTPUT,
  CopyMappingError,
  formatZodIssues,
  newCopyCounters,
  pumpCopyRows,
  recordCopyRowFailure,
  SESSION_LOG_RUN_MAX_LINES,
  SessionLog,
  SOURCE_DRIFT_MESSAGES,
  WARNING_CODES,
  type CoercedValue,
  type CoercionOptions,
  type CopyCounters,
  type CopyMeasure,
  type CopyProgress,
  type CopyRowFailure,
  type CopyPumpMappingEntry,
  type CopyWriteMode,
  type DataType,
  type SqlParameterValue,
} from '@autonomy-studio/shared';
import { AsyncEventQueue } from '../util/async-event-queue.js';
import { failed, sessionLogRunEvents } from './activity-events.js';
import { DatasetIoError } from './dataset-io-error.js';
import { makeTmpSuffix } from './fs-write.js';
import type { PreCopyScript } from './pre-copy-script.js';
import type { AutoCreateColumn } from './auto-create-table.js';
import { refuseNullOnNonNullable } from './sink-columns.js';
import {
  checkLogConnectionFolder,
  sessionLogFileName,
  sessionLogIncomplete,
  SessionLogWriter,
  sessionLogWriterOptions,
} from './session-log-file.js';
import type { IncrementalPlan, PartitionPlan, SourceIo } from './source-io.js';
import { storeWatermark } from './copy-watermark-store.js';
import { inlineRowsSource } from './inline-rows.js';
import type { ActivityContext, ActivityEvent, ResolvedDataset } from './types.js';

/** The resolved SINK connection, as `ActivityContext` declares it. */
type ActivitySink = NonNullable<ActivityContext['sink']>;

/**
 * #996 M5 slice 4b (#1134) — the `copy` activity's run path: the one place the
 * M4 reader, slice 3's pump and slice 2's atomic sink are composed.
 *
 * It lives HERE rather than in `sqlite.ts` because none of it is store-specific.
 * The dispatch schema, the mapping refusals, the counters→outputs contract and
 * the failure mapping are the same for every store; only the reader and the
 * writer differ, and those arrive through {@link CopyIo}. M7's `delimited`
 * source over the `fs` connection (#1167) reuses every line of that — it added
 * ONE member to the seam (`sourceCoercion`) and changed nothing in this body
 * beyond passing it on, which is the claim the paragraph originally made and is
 * now measured rather than predicted.
 *
 * WHY THE SOURCE I/O IS CALLER-SUPPLIED, AND THE SINK HALF NO LONGER IS.
 *
 * This paragraph used to defer a registry keyed by sink kind, and named its own
 * trigger: build it "when a second SINK exists (M10's postgres, or a CSV
 * writer), which is the condition that actually makes it pay". M10 slice 3a
 * (#1196) is that condition firing, and `copy-sink.ts` is the registry — so the
 * deferral is DISCHARGED rather than restated a third time.
 *
 * The split that survives is between the two halves, and it is not arbitrary.
 * The SOURCE half stays caller-supplied because the executor has already chosen
 * the adapter: it dispatches a copy on the source connection's kind, so the
 * running adapter IS the source's and a second dispatch table underneath would
 * have nothing to choose between. The SINK half is a genuine choice — any of
 * three source stores may write into either of two sink stores — and making
 * each source adapter choose meant the same two-way switch written three times,
 * beside three hand-written refusal sentences that would drift the moment one
 * was edited.
 *
 * The cycle argument that also held it back is what shaped the fix rather than
 * what prevented it. A registry HERE would make this module import `sqlite.ts`,
 * which imports this module to delegate; so the registry is not here. It is a
 * leaf that imports the two WRITERS — which were themselves lifted out of the
 * adapters (`sqlite-sink.ts`, `postgres-sink.ts`, over `sqlite-store.ts` and
 * `postgres-session.ts`) precisely so that it could. `copy.ts` still imports
 * neither store, which is the property that made the whole extraction worth it.
 */

/**
 * The store-specific halves of a copy, supplied by the dispatching adapter.
 *
 * Both halves are handed the RESOLVED dataset and (for the sink) the resolved
 * connection rather than reading them off `ctx` themselves. That is what lets an
 * adapter implement them without a cast: the refusal ladder below has already
 * proved both ends are present by the time either is called, and a seam that
 * took `ctx` would force every implementation to re-assert it with a `!` or an
 * `as`, which is the same claim made again with less evidence.
 */
export interface CopyIo extends SourceIo {
  /**
   * #1148 M6 (§7) — the source's ACTUAL column names, discovered WITHOUT reading
   * a row, so the gate below can run "before the first row moves".
   *
   * REQUIRED rather than optional, and that polarity is the point: an optional
   * describe is a gate a store can decline, and a store that declines it copies
   * with no source-side drift checking at all while reading exactly like one
   * that passed. M7's `delimited` source implements it from the CSV header row;
   * M10's postgres from its result-set description.
   *
   * It must classify its OWN failures — a store that cannot be REACHED is
   * `transient` and is not drift.
   */
  readonly describeSource: (args: {
    readonly dataset: ResolvedDataset;
    readonly signal: AbortSignal | undefined;
  }) => Promise<readonly string[]>;
  /**
   * The sink, already bound to its connection + dataset config. Drives the
   * batches it is given and resolves with the rows it durably wrote.
   *
   * `onBatch` reports a RUNNING TOTAL rather than a per-batch delta, matching
   * `SqliteDatasetWrite.onBatch`, so a copy that throws mid-write has still told
   * the counters how far it got.
   */
  readonly writeRows: (args: {
    readonly dataset: ResolvedDataset;
    readonly connection: ActivitySink;
    readonly columns: readonly string[];
    /** #1405 — the mapping's declared type for each of `columns`, in order. */
    readonly columnTypes: readonly DataType[];
    /** Mapped sink names whose row sets `onError: 'null'` — the sink checks them
     * against the store's own NOT NULL columns (#1162). Required, so no path
     * can reach a store without the gate. */
    readonly nullOnError: readonly string[];
    readonly mode: CopyWriteMode;
    /** Upsert's Key columns; empty means the table's primary key (C3a). */
    readonly keyColumns: readonly string[];
    /** #1600 OR41 C3b — the Pre-copy script, run once inside the write
     * transaction before the first row; `null` for none. */
    readonly preCopyScript: PreCopyScript | null;
    /** #1600 OR41 C3c — the columns Auto-create makes the sink table with when
     * it does not exist; `null` for Use existing. */
    readonly autoCreate: readonly AutoCreateColumn[] | null;
    /** #1600 OR41 C6d-1 — Skip incompatible rows; `null` is off. */
    readonly onRowRejected: ((position: number, reason: string) => void) | null;
    /** #1600 OR41 C6e-1 — Verify after copy, run before COMMIT; `null` is off. */
    readonly verifyBeforeCommit: ((rowsWritten: number) => string | null) | null;
    readonly onBatch: (rowsWritten: number) => void;
    readonly batches: AsyncIterable<readonly Record<string, CoercedValue>[]>;
    readonly signal: AbortSignal | undefined;
  }) => Promise<{ readonly rowsWritten: number }>;
  /**
   * The store-specific check on the SINK CONNECTION — returns a refusal reason,
   * or `null` to accept. Optional: a store with nothing to say about a sink
   * beyond "I can write it" simply omits it.
   *
   * It lives here, at a rung of the ladder below, rather than ahead of the
   * dispatch in the adapter, so that ORDER IS A PROPERTY OF THE LADDER and not
   * of where each caller happened to put its own guard. Ahead of dispatch it
   * ran before the two preconditions above it, so a copy that was missing a
   * dataset end AND pointed at a foreign store was told about the store — a
   * true statement about the second problem, reported instead of the first.
   */
  readonly refuseSink?: (connection: ActivitySink) => string | null;
}

/**
 * §5's declared outputs, built from the counters both halves feed and the
 * run's measures (#1600 OR41 C6f-1).
 *
 * Exactly these, in the catalog entry's order, and no more: an output a
 * pipeline can read but the catalog does not declare is unreferencable —
 * `${nodes.x.output.foo}` has nothing to validate against. `failuresByCode`
 * and `firstFailure` are therefore NOT outputs; they reach the operator as the
 * advisory below. `rowsSkipped` is ADF's name for `rowsFailed`, which stays
 * the same number so the nodes that read it keep working.
 */
function copyOutputs(
  counters: CopyCounters,
  measure: CopyMeasure,
  logPath: string | null,
  usedParallelCopies: number,
  watermark: CopyWatermarkOutput | undefined,
): Record<string, unknown> {
  return {
    rowsRead: counters.rowsRead,
    rowsWritten: counters.rowsWritten,
    rowsSkipped: counters.rowsFailed,
    rowsFailed: counters.rowsFailed,
    bytesRead: counters.bytesRead,
    truncated: counters.truncated,
    ...measure,
    // #1600 OR41 C6f-2 — one reader pumped into one sink transaction runs one
    // copy, as ADF's does when its source has no partition option. C6f-3 — a
    // partitioned read runs one per range, from the moment it is planned.
    usedParallelCopies,
    // #1600 OR41 C6c-1b — the folder log's file, null for the run log.
    logPath,
    // #1600 OR41 C5a — under Load Incremental only, so a Full copy's outputs
    // are exactly what they were.
    ...(watermark === undefined ? {} : { watermark }),
  };
}

/**
 * #1600 OR41 C5a — an Incremental copy's `watermark` output: the column, the
 * old watermark it read above, and the new one it read up to (the old one when
 * nothing was above it). Reported on a failure only when the sink committed.
 */
interface CopyWatermarkOutput {
  readonly column: string;
  readonly old: SqlParameterValue;
  readonly new: SqlParameterValue;
}

/** #1600 OR41 C5a — Load Incremental on a source that is not a database. */
export const INCREMENTAL_NEEDS_DATABASE =
  'Load Incremental reads a SQLite or PostgreSQL table or query; set Load to Full for a file source';

/**
 * #1600 OR41 C6f-3 — Dynamic range on a source whose store cannot read ranges
 * at once (SQLite, which reads on one thread, and the file formats).
 */
export const PARTITION_NEEDS_POSTGRES =
  'Partition option Dynamic range reads a PostgreSQL table; this source is read with one reader (set Partition option to None)';

/** C6f-3b — Physical partitions, on the same sources. */
export const PARTITION_PHYSICAL_NEEDS_POSTGRES =
  'Partition option Physical partitions of table reads a partitioned PostgreSQL table; this source is read with one reader (set Partition option to None)';

const logWriteFailure = (error: string) =>
  new DatasetIoError('permanent', `the session log could not be written: ${error}`);

/**
 * #1600 OR41 C6c-1b — the READER's batches, with the folder log written as they
 * go. The pump asks for the next one once it has handled the last (and the
 * sink has taken what it yielded of it, so its rejected rows are logged too),
 * so the log is flushed then (once it holds 64 KiB), and awaited, so a slow
 * mount holds the copy back rather than the buffer growing past 64 KiB and one
 * batch's lines. The reader's, not the pump's: a batch whose rows were all
 * skipped never reaches the sink, and is the batch that logs the most. After
 * the last batch it is drained.
 *
 * A failure is thrown from here, through the pump, inside the sink's write
 * transaction, so the copy stops and ROLLS BACK: both sinks pass a
 * `DatasetIoError` through as it is. The drain comes after the pump's last
 * batch line and the sink's last statement, so no line is added after it
 * before COMMIT. The throw is in the loop body, so `for await` closes the
 * reader.
 *
 * C6c-2 — Reliable (`stopOnFailure`) flushes after every batch (`sessionLogWriterOptions`)
 * and throws as above. Best effort neither throws nor drains: a failure only
 * stops the writing, the copy commits, and the success warns. Draining would
 * hold the write transaction open, up to the write bound, for an error it
 * would not act on; `close` writes the rest after COMMIT.
 */
async function* writingLog<T>(
  batches: AsyncIterable<T>,
  log: SessionLogWriter,
  stopOnFailure: boolean,
): AsyncGenerator<T> {
  for await (const batch of batches) {
    yield batch;
    await log.flushIfFull();
    if (stopOnFailure && log.failure !== undefined) throw logWriteFailure(log.failure);
  }
  if (!stopOnFailure) return;
  const failure = await log.drain();
  if (failure !== undefined) throw logWriteFailure(failure);
}

/**
 * #1600 OR41 C6a — a failed row's number as the operator reads it: from 1 among
 * the rows read (a CSV's header is not one), where `rowIndex` counts from 0. The
 * advisory and the session log both number with it, so a row has one number.
 */
function rowNumber(failure: CopyRowFailure): number {
  return failure.rowIndex + 1;
}

/**
 * The prose for a copy that dropped rows — "410 not_integral, 2 unparseable_date".
 *
 * §5 says the bounded `CoercionFailureCode` exists FOR this summary, and slice 1
 * tallies `failuresByCode` for it. Without it `rowsFailed: 412` reaches the
 * operator with no way to learn why, which is the silent-partial class §10
 * refuses — the rows are gone from the copy and nothing says what was wrong with
 * them.
 */
function failureSummary(counters: CopyCounters): string {
  const byCode = Object.entries(counters.failuresByCode)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, n]) => `${n} ${code}`)
    .join(', ');
  const first = counters.firstFailure;
  const where =
    first === undefined
      ? ''
      : ` First at row ${rowNumber(first)} into '${first.sink}': ${first.reason}.`;
  return `${counters.rowsFailed} row(s) were not written (${byCode}).${where}`;
}

/**
 * The prose for a store whose own count disagrees with what the copy sent it
 * (#1273), or `null` when they agree — see `COPY_STORE_COUNT_DIFFERS`.
 *
 * Measured against the rows SENT, not the rows read: a row that failed coercion
 * never reached the store, and `failureSummary` already accounts for it.
 */
export function storeCountAdvisory(counters: CopyCounters): string | null {
  const sent = rowsSent(counters);
  const kept = counters.rowsWritten;
  if (kept === sent) return null;
  if (kept < sent) {
    const gap = sent - kept;
    return (
      `the store kept ${kept} of the ${sent} row(s) the copy sent; ` +
      `${gap} ${gap === 1 ? 'was' : 'were'} discarded by the sink itself ` +
      '(a trigger, rule or conflict clause), not by the mapping'
    );
  }
  return (
    `the store reports ${kept} row(s) written for the ${sent} the copy sent — a rule or ` +
    "trigger on the sink rewrote the inserts, so rowsWritten is the store's count, " +
    'not rows this copy delivered'
  );
}

/** The rows the copy handed the store: every row read, less every row skipped. */
function rowsSent(counters: CopyCounters): number {
  return counters.rowsRead - counters.rowsFailed;
}

/**
 * #1600 OR41 C6e-1 — Verify after copy's verdict, or `null` when the copy is
 * consistent: ADF's rule for a table, rows read = rows written + rows skipped
 * (https://learn.microsoft.com/azure/data-factory/copy-activity-data-consistency).
 * `storeCountAdvisory`'s condition, judged before COMMIT on the store's own
 * count, which is handed in because `counters.rowsWritten` is only a tick then.
 * The skipped rows are both kinds `rowsFailed` holds: the coercion drops and
 * the rows Skip incompatible rows let the sink reject.
 */
export function verifyAfterCopyFailure(counters: CopyCounters, rowsWritten: number): string | null {
  // The advisory's own test, so the warning and the gate can never disagree.
  if (storeCountAdvisory({ ...counters, rowsWritten }) === null) return null;
  const sent = rowsSent(counters);
  return (
    `Verify after copy failed: the copy read ${counters.rowsRead} row(s) and skipped ` +
    `${counters.rowsFailed}, so ${sent} should have been written, but the store reports ${rowsWritten}`
  );
}

/**
 * Map a thrown copy failure onto its terminal event.
 *
 * The unwrap is the load-bearing part. `pumpCopyRows` is an async generator, so
 * a `CopyMappingError` — including the ones it raises before reading a single
 * row — throws on the first `next()`, which happens INSIDE the sink's
 * `for await`, inside its try block. The sink therefore wraps it as a
 * `DatasetIoError` and keeps the original on `.cause`
 * (`copy-pipeline.test.ts` pins exactly this). Reading only the outer error
 * would report "the copy into 'x' failed" and lose the bounded mapping code,
 * which is the one piece of the message that tells an author what to fix.
 *
 * Everything else passes its `kind` through UNCHANGED. §4 makes the sink the
 * owner of that verdict — it is the layer that knows whether its transaction
 * rolled back — so re-classifying here would second-guess the only code with
 * the evidence.
 */
export function copyFailure(err: unknown): ActivityEvent {
  const mapping =
    err instanceof CopyMappingError
      ? err
      : err instanceof DatasetIoError && err.cause instanceof CopyMappingError
        ? err.cause
        : null;
  if (mapping !== null) {
    return failed('permanent', `copy mapping refused (${mapping.code}): ${mapping.message}`);
  }
  if (err instanceof DatasetIoError) {
    const partial = err.partialWritePossible ? ' (the sink may hold a partial write)' : '';
    return failed(err.kind, `${err.message}${partial}`, {
      partialWritePossible: err.partialWritePossible,
    });
  }
  // Fail-safe: an unrecognised throw is a programming fault, never something to
  // blind-retry into an operator's store.
  return failed('permanent', err instanceof Error ? err.message : String(err));
}

/**
 * Run one `copy`, streaming its refusals and exactly one terminal event.
 *
 * The refusal ladder is ordered so that nothing opens a store until every fact
 * that can refuse the copy has been checked.
 */
export async function* runCopyActivity(
  ctx: ActivityContext,
  io: CopyIo,
): AsyncGenerator<ActivityEvent> {
  const held: { log?: SessionLogWriter } = {};
  try {
    yield* copyRows(ctx, io, held);
  } finally {
    // #1600 OR41 C6c-1b — every terminal closes the folder log; this covers a
    // consumer that stops iterating early, and waits for it (each write and the
    // close have their own bound). `close` answers a second call with its
    // first, and reports a failure rather than throwing it.
    await held.log?.close();
  }
}

async function* copyRows(
  ctx: ActivityContext,
  storeIo: CopyIo,
  held: { log?: SessionLogWriter },
): AsyncGenerator<ActivityEvent> {
  // #1600 OR41 C6f-1 — the copy's duration runs from here to its terminal.
  const startedMs = performance.now();
  const source = ctx.datasets?.source;
  const sink = ctx.datasets?.sink;
  if (source === undefined || sink === undefined) {
    // 4a's dispatch seam resolves both ends before an adapter runs, and the
    // catalog's `datasetKinds` is what makes it do so. The adapter re-states the
    // requirement rather than trusting it: an activity is reachable through any
    // entry that names this connection kind, and a future entry that forgot to
    // declare a sink would otherwise reach here with `undefined` and copy
    // nothing while reporting success.
    yield failed('permanent', 'copy requires both a source and a sink dataset');
    return;
  }
  if (ctx.sink === undefined) {
    yield failed('permanent', 'copy requires a sink connection — the store it writes into');
    return;
  }
  // Bound once, narrowed: the write below runs inside a closure, where the
  // `ctx.sink` check above no longer narrows the property.
  const sinkConnection = ctx.sink;
  const sinkRefusal = storeIo.refuseSink?.(sinkConnection) ?? null;
  if (sinkRefusal !== null) {
    yield failed('permanent', sinkRefusal);
    return;
  }

  const parsed = copyDispatchInputSchema.safeParse(ctx.input);
  if (!parsed.success) {
    // Through `formatZodIssues`, not `error.message` — the raw `.message` on
    // Zod 4 is a pretty-printed JSON array, so a one-line fault arrived as a
    // multi-line blob in the run log. #1172 made that reachable for a config an
    // operator could plausibly hold: a version minted with `mapping: []` before
    // that refusal existed now fails HERE, and this is the sentence it fails
    // with. First use of the helper in `packages/server` — it was written for
    // the same job on the web side.
    yield failed(
      'permanent',
      `invalid copy activity config: ${formatZodIssues(parsed.error.issues)}`,
    );
    return;
  }
  const { mapping, mode } = parsed.data;
  // #1600 OR41 C2b — Inline rows read no store: their reader stands in for the
  // source store's, whatever store the source end binds, and the sink half is
  // the store's as ever. Without a partitioned or incremental read, which the
  // ladder below refuses as it would on any source that has none.
  const io: CopyIo =
    source.kind === 'inline'
      ? {
          ...inlineRowsSource(mapping),
          writeRows: storeIo.writeRows,
          ...(storeIo.refuseSink === undefined ? {} : { refuseSink: storeIo.refuseSink }),
        }
      : storeIo;
  const keyColumns = parsed.data.keyColumns ?? [];
  // #1600 OR41 C3b — the script and its (already substituted) bind values travel
  // together; each sink checks the statement against its own store's rules.
  const preCopyScript: PreCopyScript | null =
    parsed.data.preCopyScript === undefined
      ? null
      : { sql: parsed.data.preCopyScript, parameters: parsed.data.preCopyScriptParameters ?? {} };
  // #1600 OR41 C3c — the mapping's sink names and declared types, in mapping
  // order. Each sink checks its store's own limits on them.
  const autoCreate: readonly AutoCreateColumn[] | null =
    parsed.data.tableOption === 'autoCreate'
      ? mapping.map((row) => ({ name: row.sink, type: row.type }))
      : null;

  // The sink rows that may carry an injected null — computed once, because the
  // same list goes to the sink so the store's OWN schema is checked too (#1162).
  const nullOnError = mapping.filter((row) => row.onError === 'null').map((row) => row.sink);
  const refusal = refuseNullOnNonNullable(nullOnError, {
    kind: 'dataset',
    columns: sink.columns,
  });
  if (refusal !== null) {
    yield failed('permanent', refusal);
    return;
  }

  // #1600 OR41 C6c-1b — Write to Folder: the log's connection and folder are the
  // ladder's last rung, before anything opens a store, so a bad one fails the
  // copy with nothing read or written (Files as-is's rule, C6c-1a). No source
  // overlap rule: a rows source is one table or file, and the log's name is the
  // attempt's own, created exclusively. From here every terminal keeps the file.
  let logFile: SessionLogWriter | undefined;
  if (parsed.data.logLevel !== 'off' && parsed.data.logTo === 'folder') {
    let opened: { ok: true; writer: SessionLogWriter } | { ok: false; error: string };
    try {
      const checked = await checkLogConnectionFolder(ctx.logConnection, parsed.data.logFolder);
      opened = checked.ok
        ? await SessionLogWriter.open(
            checked.dir,
            sessionLogFileName(makeTmpSuffix(ctx)),
            sessionLogWriterOptions(parsed.data.logMode),
          )
        : checked;
    } catch (err) {
      yield copyFailure(err);
      return;
    }
    if (!opened.ok) {
      yield failed('permanent', opened.error);
      return;
    }
    logFile = opened.writer;
    held.log = logFile;
  }
  // #1600 OR41 C6a — the session log (catalogue §4.1, §5). To the run log, capped
  // as it is kept: a copy can skip every row it reads, and the run log shows
  // only the first `SESSION_LOG_RUN_MAX_LINES`. Its lines are yielded at the
  // terminal, never streamed: a running row's latest `node.output` is its
  // progress hint, which a log line would replace. C6c-1b — to a folder, every
  // line, handed to the file as it is kept.
  const folderLog = logFile;
  const bestEffort = parsed.data.logMode === 'bestEffort';
  const log = new SessionLog(
    parsed.data.logLevel,
    undefined,
    folderLog === undefined
      ? { keepAtMost: SESSION_LOG_RUN_MAX_LINES }
      : { onLine: (line) => folderLog.append(line) },
  );
  let logPath: string | null = null;
  let logEnded = false;
  /**
   * The log's last act before a terminal, once (a throw after the success
   * path's yield reaches the catch): the run log's lines, or the folder log
   * ended with `failure` as an Error line (the file is read without the node's
   * error beside it, as Delete's and Files as-is's are; the run log needs
   * none, C6a), closed, and `logPath` set. The folder log's error if it could
   * not be closed. The executor drains an adapter to its terminal, so every
   * terminal below ends the log.
   */
  async function* endLog(failure?: string): AsyncGenerator<ActivityEvent, string | undefined> {
    if (logEnded) return undefined;
    logEnded = true;
    if (folderLog === undefined) {
      yield* sessionLogRunEvents(log);
      return undefined;
    }
    if (failure !== undefined) log.add('Error', 'Copy', '', failure);
    const closed = await folderLog.close();
    // C6c-2 — under Best effort the file is named whatever the close said: it
    // holds the lines written before the error, and the success warns.
    if (closed.ok || bestEffort) logPath = folderLog.path;
    return closed.ok ? undefined : closed.error;
  }
  /** A refusal once the log is open: the log ended with it, then the refusal. */
  async function* refuse(terminal: ActivityEvent): AsyncGenerator<ActivityEvent> {
    yield* endLog(terminal.type === 'failed' ? terminal.error : undefined);
    yield terminal;
  }

  // §7's SOURCE half, and the reason M6 exists: until now the only source-column
  // check ran inside `planColumns`, from the FIRST ROW's key set. That meant it
  // fired from inside the sink's already-open write transaction, and did not
  // fire AT ALL against an empty source — a mapping naming a column the store
  // does not have reported SUCCESS over 0 rows.
  //
  // This rung sits AFTER the refusals above and BEFORE anything is opened for
  // writing, which is exactly what §7 means by "checked before the first row
  // moves". The pump's own check STAYS: it is the binding-time truth, it has
  // seen the rows, and it is what catches a source that changed between being
  // described and being read. They share one predicate (`schema-drift.ts`) so
  // they cannot disagree about what "the same column" means.
  //
  // This rung used to be wrapped in `if (mapping.length > 0)`, skipping the
  // describe so as not to open the source store for a dispatch that was already
  // doomed — which would have reported whatever that open failed with instead
  // of the actual fault. #1172 REMOVED that wrapper rather than leaving it: the
  // parse above now refuses `[]` outright, so it had become provably dead code
  // in the same function as the check that made it so.
  //
  // It is NOT the counterpart of `pump.ts`'s surviving `empty_mapping` guard,
  // and the two should not be read as a pair. That one lives across a module
  // boundary, in `shared`, where it cannot see whether a schema ran; this one
  // sat three lines below the parse that subsumes it, protecting nothing and
  // inviting the next reader to wonder what reaches it. (Both are in fact
  // unreachable today — every live caller of the pump arrives through this
  // function — but only one of them is entitled to assume that. `pump.ts` says
  // so in its own words.)
  //
  // `sourceCoercion` is still derived HERE rather than at its point of use: it
  // parses the source dataset's config and may THROW on one it cannot read, and
  // the options object handed to `pumpCopyRows` is built EAGERLY, so deriving
  // it there would report "invalid delimited dataset config" in place of the
  // fault an operator actually needs to see. That reason is independent of the
  // mapping's length and outlives the wrapper.
  // Declared without seeds: the `catch` below RETURNS, so reaching past the
  // block means both were assigned. Seeding them was the wrapper's doing — an
  // empty mapping used to leave both at their defaults — and outliving it, an
  // unused initializer is a value nothing can ever read.
  let sourceColumns: readonly string[];
  let coercion: CoercionOptions;
  try {
    sourceColumns = await io.describeSource({ dataset: source, signal: ctx.signal });
    coercion = io.sourceCoercion(source);
  } catch (err) {
    // Through the SAME mapper the copy body uses, so a store that could not be
    // REACHED keeps its own `kind`. Reporting a `SQLITE_BUSY` here as a
    // permanent mapping fault would send an operator to fix a mapping that is
    // correct, and would deny a retry that would have worked.
    yield* refuse(copyFailure(err));
    return;
  }
  const drift = checkSourceDrift(mapping as readonly CopyPumpMappingEntry[], sourceColumns);
  if (drift.ambiguous.length > 0 || drift.missing.length > 0) {
    // Ambiguity first, and missing second, matching the order `planColumns`
    // reports them in: an ambiguous name cannot be resolved at all, where a
    // missing one at least has a legitimate `onError: 'null'` answer. The two
    // paths must read identically — an operator who sees one message at dispatch
    // and a differently-worded one at bind time has to work out whether they are
    // the same problem.
    const error =
      drift.ambiguous.length > 0
        ? new CopyMappingError(
            'ambiguous_source_column',
            SOURCE_DRIFT_MESSAGES.ambiguous(drift.ambiguous),
          )
        : new CopyMappingError(
            'missing_source_column',
            SOURCE_DRIFT_MESSAGES.missing(drift.missing),
          );
    yield* refuse(copyFailure(error));
    return;
  }

  // The sink's write column list is the mapping's OWN sink names — every row,
  // including expression-only ones, which write a constant and are as much a
  // written column as a copied one. It cannot be derived from the rows the pump
  // yields: a batch whose rows all failed yields nothing at all.
  const columns = mapping.map((row) => row.sink);
  // #1405 — each column's declared type, for a sink whose format stores types
  // (a Parquet file); a database sink takes its own table's types.
  const columnTypes = mapping.map((row) => row.type);
  const counters = newCopyCounters();
  // #1600 OR41 C6f-1 — Verify after copy found a mismatch (ADF's
  // InconsistentData Found). It fails the copy, so only the failure path says so.
  let inconsistent = false;
  const measured = (): CopyMeasure =>
    copyMeasure(startedMs, performance.now(), counters.bytesRead, {
      verified: parsed.data.validateDataConsistency,
      result: inconsistent ? 'found' : 'none',
    });
  // #1600 OR41 C6d-1 — the read index of each row in the batch the sink is
  // writing, so a row it rejects is numbered as the source row it came from.
  let sinkBatchRows: readonly number[] = [];
  const sinkTable = typeof sink.config['table'] === 'string' ? sink.config['table'] : sink.name;
  // The store's reason names the column or constraint, never the value.
  const onRowRejected = parsed.data.skipIncompatibleRows
    ? (position: number, reason: string): void => {
        const rowIndex = sinkBatchRows[position];
        // Unreachable: the pump gives an index for every row it hands the sink.
        if (rowIndex === undefined) throw new Error('a rejected row has no source row');
        const failure: CopyRowFailure = {
          rowIndex,
          sink: sinkTable,
          code: 'sink_rejected',
          reason,
        };
        recordCopyRowFailure(counters, failure);
        logRowSkip(failure);
      }
    : null;
  // One line shape for a skipped row, whichever half of the copy dropped it.
  // The reason never holds the value (`coerce.ts`, and each sink's
  // `incompatibleRowReason`), so no row data reaches the log.
  function logRowSkip(f: CopyRowFailure): void {
    log.add(
      'Warning',
      'TabularRowSkip',
      `row ${rowNumber(f)}`,
      `${f.code}: into '${f.sink}': ${f.reason}`,
    );
  }
  // Where the batch just pumped began, for Everything's per-batch line.
  let batchFrom = { rowsRead: 0, rowsFailed: 0 };

  // §7 row 4 — ALLOWED, so it never blocks the copy, and never silent either.
  // Yielded HERE, before the write, rather than beside the terminal like
  // `COPY_ROWS_FAILED`: that one is a fact the copy only learns by running,
  // while this one is already known. Emitting it once up front is what puts it
  // on the FAILING path too — and a copy that then failed for an unrelated
  // reason is exactly the one whose operator is reading the log. The executor
  // streams adapter events into the log in the order they are yielded
  // (`executor.ts`, #1135), so this lands before any row is written.
  if (drift.unmapped.length > 0) {
    yield {
      type: 'warned',
      code: WARNING_CODES.COPY_SOURCE_COLUMNS_UNMAPPED,
      reason:
        `the source carries ${drift.unmapped.length} column(s) the mapping does not read: ` +
        `${drift.unmapped.map((c) => `'${c}'`).join(', ')}`,
    };
  }

  // #1600 OR41 C6f-3 — Dynamic range is planned HERE, after every refusal above
  // and before the write: its own refusals (a source that cannot be split, a
  // column that is not an integer) must land before the sink's transaction, its
  // Pre-copy script or its Auto-create run. The plan holds a session from here,
  // so every path below releases it (`plan.close` in the write's `finally`).
  const batchRows =
    parsed.data.writeBatchSize === undefined ? {} : { batchRows: parsed.data.writeBatchSize };
  let plan: PartitionPlan | undefined;
  let usedParallelCopies = 1;
  if (parsed.data.partitionOption !== 'none') {
    if (io.planPartitions === undefined) {
      yield* refuse(
        failed(
          'permanent',
          parsed.data.partitionOption === 'physicalPartitions'
            ? PARTITION_PHYSICAL_NEEDS_POSTGRES
            : PARTITION_NEEDS_POSTGRES,
        ),
      );
      return;
    }
    const lower = parsed.data.partitionLowerBound;
    const upper = parsed.data.partitionUpperBound;
    try {
      plan = await io.planPartitions({
        dataset: source,
        signal: ctx.signal,
        ...batchRows,
        partition:
          parsed.data.partitionOption === 'physicalPartitions'
            ? { kind: 'physicalPartitions', names: parsed.data.partitionNames ?? [] }
            : {
                kind: 'dynamicRange',
                degree: parsed.data.parallelCopies,
                ...(parsed.data.partitionColumnName === undefined
                  ? {}
                  : { column: parsed.data.partitionColumnName }),
                ...(typeof lower === 'number' || typeof lower === 'string' ? { lower } : {}),
                ...(typeof upper === 'number' || typeof upper === 'string' ? { upper } : {}),
              },
      });
    } catch (err) {
      yield* refuse(copyFailure(err));
      return;
    }
    usedParallelCopies = plan.partitions;
  }
  const partitionPlan = plan;

  // #1600 OR41 C5a — Load Incremental: the new watermark is read before the sink
  // opens, so a bad column or a file source refuses with nothing written.
  // Automatic reads the old watermark the executor stored (`ctx.copyWatermark`);
  // without it the copy refuses rather than copying every row again.
  let incremental: IncrementalPlan | undefined;
  let watermark: CopyWatermarkOutput | undefined;
  if (parsed.data.load === 'incremental') {
    const column = parsed.data.watermarkColumnName;
    if (column === undefined) {
      yield* refuse(failed('permanent', 'Load Incremental needs a watermark column'));
      return;
    }
    if (io.planIncremental === undefined) {
      yield* refuse(failed('permanent', INCREMENTAL_NEEDS_DATABASE));
      return;
    }
    let old: SqlParameterValue;
    if (parsed.data.watermarkFrom === 'expression') {
      old = parsed.data.watermarkOld ?? null;
    } else if (ctx.copyWatermark === undefined) {
      yield* refuse(
        failed('permanent', 'Watermark from Automatic has no stored watermark to read'),
      );
      return;
    } else {
      old = ctx.copyWatermark.old;
    }
    try {
      incremental = await io.planIncremental({
        dataset: source,
        signal: ctx.signal,
        ...batchRows,
        watermark: { column, old },
      });
    } catch (err) {
      yield* refuse(copyFailure(err));
      return;
    }
    watermark = { column, old, new: incremental.next };
  }
  const incrementalPlan = incremental;

  // §5 — "a long copy must not look hung". One tick per batch, off the PUMP's
  // `onBatch` rather than the sink's: the pump fires it after the sink has taken
  // the batch (so `counters.rowsWritten` is that batch's number), AND for a batch
  // whose rows all failed coercion, which never reaches the sink at all — the
  // copy that most needs to show it is still moving.
  //
  // The write runs as a promise while this generator drains the queue, because
  // both callbacks are synchronous and fire inside the driven writer, where a
  // generator cannot `yield`. The executor streams what this yields into the log
  // as it arrives (#1135), so a tick reaches the run page while the copy runs.
  const ticks = new AsyncEventQueue<CopyProgress>();
  // An async IIFE rather than a bare call: a `writeRows` that throws
  // SYNCHRONOUSLY must still land in the catch below, as it did when the call
  // sat inside that `try`.
  // C6c-1b — the folder log is written between the batches the reader gives.
  const logged = <T>(batches: AsyncIterable<T>): AsyncIterable<T> =>
    folderLog === undefined ? batches : writingLog(batches, folderLog, !bestEffort);
  const write = (async () =>
    io.writeRows({
      columns,
      columnTypes,
      nullOnError,
      mode,
      keyColumns,
      preCopyScript,
      autoCreate,
      onRowRejected,
      // #1600 OR41 C6e-1 — by then the pump has drained, so the read and
      // skipped counts are final, and the sink's rejections are in them.
      verifyBeforeCommit: parsed.data.validateDataConsistency
        ? (rowsWritten) => {
            const failure = verifyAfterCopyFailure(counters, rowsWritten);
            if (failure !== null) inconsistent = true;
            return failure;
          }
        : null,
      onBatch: (rowsWritten) => {
        counters.rowsWritten = rowsWritten;
      },
      dataset: sink,
      connection: sinkConnection,
      // #1600 OR41 C3b — Batch size. The pump passes batches through one for one,
      // so the reader's batch is the sink's; absent keeps the reader's default.
      batches: pumpCopyRows(
        logged(
          partitionPlan?.batches ??
            incrementalPlan?.batches ??
            io.readBatches({ dataset: source, signal: ctx.signal, ...batchRows }),
        ),
        {
          mapping: mapping as readonly CopyPumpMappingEntry[],
          counters,
          // §6.4 — the SOURCE's facts, never the sink's. A CSV declares how it
          // spells NULL and how it writes a date; the store being written into
          // has real types and a real NULL and declares neither. Derived at the
          // describe rung above rather than inline here — see the note there for
          // why the empty-mapping guard has to cover both.
          coercion,
          onRowFailure: logRowSkip,
          onSinkBatch: (rowIndices) => {
            sinkBatchRows = rowIndices;
          },
          onBatch: () => {
            // "Read", never "written": the sink's tick is not committed truth.
            // Called once the sink has taken the batch, so a batch the sink
            // fails on gets its skip lines but no batch line.
            const read = counters.rowsRead - batchFrom.rowsRead;
            const skipped = counters.rowsFailed - batchFrom.rowsFailed;
            if (read > 0) {
              log.add(
                'Info',
                'TabularRowBatch',
                `rows ${batchFrom.rowsRead + 1}-${counters.rowsRead}`,
                `read ${read} row${read === 1 ? '' : 's'}, ${skipped} skipped`,
              );
            }
            batchFrom = { rowsRead: counters.rowsRead, rowsFailed: counters.rowsFailed };
            ticks.push({
              rowsRead: counters.rowsRead,
              rowsInFlight: counters.rowsWritten,
              rowsFailed: counters.rowsFailed,
            });
          },
        },
      ),
      signal: ctx.signal,
    }))()
    .then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    .finally(() => ticks.close());
  let outcome: Awaited<typeof write>;
  // #1600 OR41 C5a — the watermark of a copy whose sink committed, and why
  // Automatic's could not be stored (null when it was, or when there is none).
  let committed: CopyWatermarkOutput | undefined;
  let storeError: string | null = null;
  try {
    for await (const progress of ticks) {
      yield { type: 'output', name: COPY_PROGRESS_OUTPUT, value: progress };
    }
  } finally {
    // In `finally`, not after the loop: a consumer that closes this generator
    // mid-copy must not leave the write — an open transaction on the operator's
    // store — running under nobody. Closing waits for it, as the executor waits
    // for its adapter; only a normal exit goes on to read the outcome.
    outcome = await write;
    // C5a — stored here, the moment the sink has committed: a consumer that
    // closes this generator once the write is done must not leave the rows
    // committed and the watermark behind (the next run would copy them again).
    if (outcome.ok && watermark !== undefined) {
      committed = watermark;
      if (parsed.data.watermarkFrom === 'automatic')
        storeError = storeWatermark(ctx, watermark.new, 'rows were committed');
    }
    // C6f-3 — a sink that failed before pulling a row never iterated the plan.
    await partitionPlan?.close();
  }

  try {
    if (!outcome.ok) throw outcome.error;
    const { result } = outcome;
    counters.rowsWritten = result.rowsWritten;
    // #1600 OR41 C5a — Automatic's watermark was stored as the sink committed
    // (above); one that could not be fails the node, with the rows committed.
    if (storeError !== null) {
      yield* endLog(storeError);
      for (const [name, value] of Object.entries(
        copyOutputs(counters, measured(), logPath, usedParallelCopies, committed),
      )) {
        yield { type: 'output', name, value };
      }
      yield failed('permanent', storeError);
      return;
    }
    // `close` reports a failure rather than throwing it, so the committed count
    // is never zeroed by the catch below.
    const logError = yield* endLog();
    if (counters.rowsFailed > 0) {
      yield {
        type: 'warned',
        code: WARNING_CODES.COPY_ROWS_FAILED,
        reason: failureSummary(counters),
      };
    }
    const discrepancy = storeCountAdvisory(counters);
    if (discrepancy !== null) {
      yield {
        type: 'warned',
        code: WARNING_CODES.COPY_STORE_COUNT_DIFFERS,
        reason: discrepancy,
      };
    }
    if (logError !== undefined && folderLog !== undefined) {
      if (bestEffort) {
        // C6c-2 — Best effort: the rows are committed, and the file misses lines.
        yield sessionLogIncomplete(folderLog.path, logError);
      } else {
        // The residual of C6c-1b's rule: everything was written before COMMIT,
        // so only closing the file is left to fail, and the rows are committed.
        // The counts are reported, then the failure (Files as-is's rule, C6c-1a).
        for (const [name, value] of Object.entries(
          copyOutputs(counters, measured(), null, usedParallelCopies, committed),
        )) {
          yield { type: 'output', name, value };
        }
        const n = counters.rowsWritten;
        yield failed(
          'permanent',
          `copied ${n} row${n === 1 ? '' : 's'}, but the session log '${folderLog.path}' could not be written: ${logError}`,
        );
        return;
      }
    }
    yield {
      type: 'succeeded',
      outputs: copyOutputs(counters, measured(), logPath, usedParallelCopies, watermark),
    };
  } catch (err) {
    // §10: "a cancel must never leave a silent partial". `node.failed` carries no
    // outputs, so a failed or cancelled copy would otherwise report how far it
    // got NOWHERE — the counters would die with the throw. Emitting them as
    // `output` events first is what makes a partial legible; the executor keeps
    // every event it was handed regardless of which terminal follows.
    //
    // On the SUCCESS path they would be redundant with `succeeded.outputs`, so
    // they are emitted here only. The per-batch `COPY_PROGRESS_OUTPUT` ticks
    // (#1299) are a different thing and already streamed above. The sink's
    // `onBatch` ticks the RUNNING TOTAL of rows inserted into the still-OPEN
    // transaction, and the sink's own docblock is explicit that "a tick is
    // progress, not committed truth … an operator can legitimately see '500
    // rows' moments before the copy reports that it wrote none". Reporting that
    // tick as the final count would do exactly what it warns against, in the
    // worse direction: claiming rows landed on a run that wrote nothing.
    //
    // `partialWritePossible` is the sink's own verdict on that question — false
    // means it can PROVE the store is in its pre-copy state (a rolled-back
    // transaction, or a read that never wrote). Where it can prove it, the
    // honest count is 0. Where it cannot, the running total is the best evidence
    // there is and `copyFailure` says so in the message.
    if (err instanceof DatasetIoError && !err.partialWritePossible) {
      counters.rowsWritten = 0;
    }
    // The run log gets no Error line: the failure is the node's error, which the
    // Logs tab already shows. A folder log ends with it (`endLog`). A failure
    // keeps its own error, whatever the folder log's close reports.
    const terminal = copyFailure(err);
    yield* endLog(terminal.type === 'failed' ? terminal.error : undefined);
    // C5a — a watermark only when the sink committed: a rolled-back copy's
    // `new` would read as copied up to a value nothing landed for.
    for (const [name, value] of Object.entries(
      copyOutputs(counters, measured(), logPath, usedParallelCopies, committed),
    )) {
      yield { type: 'output', name, value };
    }
    if (counters.rowsFailed > 0) {
      yield {
        type: 'warned',
        code: WARNING_CODES.COPY_ROWS_FAILED,
        reason: failureSummary(counters),
      };
    }
    yield terminal;
  }
}
