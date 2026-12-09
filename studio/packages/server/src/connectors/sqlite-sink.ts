import { stat } from 'node:fs/promises';
import Database from 'better-sqlite3';
import {
  COPY_WRITE_MODES,
  formatZodIssues,
  SKIP_INCOMPATIBLE_UPSERT_REFUSAL,
  VERIFY_CONSISTENCY_UPSERT_REFUSAL,
  type CoercedValue,
  type CopyWriteMode,
  type DatasetKind,
} from '@autonomy-studio/shared';
import {
  COPY_BATCH_ROWS,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_COMMIT_RETRY_MS,
  SQLITE_COMMIT_RETRY_PAUSE_MS,
} from '../limits.js';
import { KeyedQueue } from '../util/keyed-queue.js';
import { DatasetIoError } from './dataset-io-error.js';
import {
  preCopyScriptRefusal,
  usedSqliteParameters,
  type PreCopyScript,
} from './pre-copy-script.js';
import { classifySinkFailure } from './error-kind.js';
import { yieldToEventLoop } from './scheduling.js';
import { quoteIdentifier } from './sql-identifier.js';
import { autoCreateTableSql, type AutoCreateColumn } from './auto-create-table.js';
// #1196 — the mapped→actual resolver moved to a leaf when postgres became the
// second sink; the matching rule is not store-specific.
import {
  refuseNullKey,
  refuseNullOnNonNullable,
  resolveSinkColumns,
  resolveUpsertKeys,
  type SinkColumn,
  type UpsertKeyTarget,
} from './sink-columns.js';
import {
  confineStorePath,
  findSqliteRelation,
  parseTableTarget,
  primarySqliteCode,
  quoteStoreIdentifier,
  sqliteConnectionConfigSchema,
  storeFailure,
  type SqliteValue,
} from './sqlite-store.js';

/**
 * #1196 M10 slice 3a — the sqlite SINK, moved out of `sqlite.ts` whole.
 *
 * Nothing here changed: this is §4's atomic sink exactly as M5 slice 2 built it.
 * It moved because slice 3a gives `copy` a SECOND sink, and the two writers have
 * to be reachable from one dispatcher every source adapter imports
 * (`copy-sink.ts`). Left in `sqlite.ts`, that dispatcher would import the
 * adapter that imports it. `sqlite-store.ts` holds the primitives this file and
 * the reader both need, so neither has to import the other.
 */

/**
 * One value a sink may bind.
 *
 * `CoercedValue` (slice 1) is the vocabulary the coercion matrix produces, and
 * taking it rather than `unknown` is what stops this file writing casts — "a
 * cast that claims a type its value is outside of is the failure no type error
 * catches" (`datamove/coerce.ts`). It used to be widened here by `Uint8Array`,
 * which no coercion could produce; #1131's `binary` type put the member in
 * `CoercedValue` itself, so a BLOB→BLOB copy now reaches this sink and the
 * alias is the matrix's vocabulary exactly.
 */
export type SinkValue = CoercedValue;

/** The copy's Write behaviour (catalogue §4.1). `truncate` is `overwrite` here: SQLite has no TRUNCATE. */
export type SqliteWriteMode = CopyWriteMode;

/** What one dataset write needs to know. */
export interface SqliteDatasetWrite {
  /** The `sqlite` connection's stored config — RE-PARSED here, never trusted. */
  readonly connectionConfig: Record<string, unknown>;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  /** The sink columns this copy writes, matched case-insensitively (§7). */
  readonly columns: readonly string[];
  /** Mapped sink names whose row sets `onError: 'null'` — the sink checks them
   * against the store's own NOT NULL columns (#1162). Required, so no path
   * can reach a store without the gate. */
  readonly nullOnError: readonly string[];
  readonly mode: SqliteWriteMode;
  /** Upsert's Key columns (C3a); empty or absent means the table's primary key. */
  readonly keyColumns?: readonly string[];
  /** #1600 OR41 C3b — the Pre-copy script, run once inside the write
   * transaction before the first row. Absent or `null` runs none. */
  readonly preCopyScript?: PreCopyScript | null;
  /** #1600 OR41 C3c — Auto-create from mapping: the columns to create the
   * table with when it does not exist. Absent or `null` creates nothing. */
  readonly autoCreate?: readonly AutoCreateColumn[] | null;
  /**
   * #1600 OR41 C6d-1 — Skip incompatible rows: called with a rejected row's
   * position in its batch and the store's reason, and the copy goes on. Absent
   * or `null` is off, and the first rejected row fails the copy as before.
   * Refused with Upsert, as the config is.
   */
  readonly onRowRejected?: ((position: number, reason: string) => void) | null;
  /**
   * #1600 OR41 C6e-1 — Verify after copy: called once the last batch is
   * written and before COMMIT, with the store's own count of the rows it kept.
   * A reason fails the copy `permanent` and rolls everything back; `null`
   * commits. Absent or `null` is off. Refused with Upsert, as the config is.
   */
  readonly verifyBeforeCommit?: ((rowsWritten: number) => string | null) | null;
  /** Honoured at BATCH BOUNDARIES (§10) — a run cancel rolls the copy back. */
  readonly signal?: AbortSignal;
  /**
   * §5's progress channel: the RUNNING TOTAL after each batch is inserted into
   * the OPEN transaction. Per batch, never per row — one event per row is the
   * log-volume problem §5 forbids. It exists now rather than at slice 3 because
   * a `Promise<{rowsWritten}>` gives the pump nothing to tick from until the
   * write has already finished, and adding it later would change a shipped
   * signature.
   *
   * **A tick is progress, not committed truth**, and the pump must not present
   * it as the latter: these rows sit in an uncommitted transaction, so a later
   * failure rolls every ticked row back. An operator can legitimately see
   * "500 rows" moments before the copy reports that it wrote none.
   */
  readonly onBatch?: (rowsWritten: number) => void;
}

/** What a completed write reports. */
export interface SqliteWriteResult {
  readonly rowsWritten: number;
}

/**
 * Bind one value, converting only where better-sqlite3 cannot take the value as
 * it stands.
 *
 * The boolean arm is load-bearing and measured, not defensive: on 12.11.1,
 * `run(true)` THROWS — "SQLite3 can only bind numbers, strings, bigints,
 * buffers, and null" — while `CoercedValue` includes `boolean`, so EVERY
 * `boolean`-typed mapping column would fail at bind time without it. 1/0 is
 * SQLite's own boolean representation.
 *
 * `undefined` is REFUSED rather than bound. Measured: better-sqlite3 accepts it
 * and stores NULL, which would turn a mapping row whose value never arrived into
 * a silent null in the operator's data — the shape of failure this codebase
 * refuses elsewhere as "an absent fact must never be manufactured".
 */
function bindValue(value: SinkValue | undefined, column: string): SqliteValue {
  if (value === undefined) {
    throw new DatasetIoError(
      'permanent',
      `no value was supplied for the sink column '${column}' (an absent value is refused, never written as NULL)`,
    );
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/**
 * The sink table's ACTUAL column spellings, or why it cannot be a sink.
 *
 * Two measured reasons this is not "`pragma_table_info` returned rows":
 *  - a **VIEW** reports its columns through `pragma_table_info` exactly as a
 *    table does, so an emptiness check passes for one — and the real refusal
 *    ("cannot modify v because it is a view") then fires INSIDE the transaction,
 *    in `overwrite` (or `truncate`) mode after `DELETE FROM v` was already attempted. §7 requires
 *    the gate before the first row moves, so the type comes from `sqlite_master`;
 *  - a GENERATED column is absent from `table_info` (it is in `table_xinfo` with
 *    `hidden=2`) and refuses an INSERT with "cannot INSERT into generated
 *    column". Mapping one is therefore reported as "absent from the sink", which
 *    is imprecise but never wrong about the outcome. Named here so M6 does not
 *    rediscover it.
 *
 * Returns a discriminated result rather than an empty array, so "no such table",
 * "it is a view" and "here are the columns" are three answers and not one
 * overloaded one.
 */
function describeSinkTable(
  db: Database.Database,
  schemaName: string,
  table: string,
):
  | {
      ok: true;
      name: string;
      columns: string[];
      notNull: ReadonlySet<string>;
      /** The primary key's columns in key order, the default Upsert key (C3a). */
      primaryKey: string[];
    }
  | { ok: false; reason: string } {
  const qualifiedSchema = quoteIdentifier(schemaName, 'schema');
  // `COLLATE NOCASE` — `findSqliteRelation` says why; `resolveSinkColumns`
  // lower-cases for the same reason, so the table and its columns agree.
  const found = findSqliteRelation(db, schemaName, table);
  if (found === undefined) {
    return { ok: false, reason: `there is no table '${table}' in the store` };
  }
  if (found.type !== 'table') {
    return {
      ok: false,
      reason: `'${table}' is a ${String(found.type)}, not a table, so it cannot be written to`,
    };
  }
  // The store's own spelling from here on, so the statement reads like the schema.
  const columns = db
    .prepare('SELECT name, type, "notnull" AS "notNull", pk FROM pragma_table_info(?, ?)')
    .all(found.name, schemaName) as { name: string; type: string; notNull: number; pk: number }[];
  const hasTrigger =
    db
      .prepare(
        `SELECT 1 FROM ${qualifiedSchema}.sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE`,
      )
      .get(found.name) !== undefined;
  return {
    ok: true,
    name: found.name,
    columns: columns.map((c) => c.name),
    primaryKey: columns
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name),
    notNull: certainlyNotNull(columns, typeof found.sql === 'string' ? found.sql : '', hasTrigger),
  };
}

/**
 * #1162 — the columns that CERTAINLY refuse an explicit NULL, for
 * `refuseNullOnNonNullable`'s store half.
 *
 * `pragma_table_info.notnull` is NOT that set. Measured (better-sqlite3), each of
 * these reports `notnull = 1` and still ACCEPTS a NULL:
 *  - `id INTEGER PRIMARY KEY NOT NULL` — a rowid alias assigns a value;
 *  - `NOT NULL ON CONFLICT REPLACE DEFAULT 7` — the default is substituted;
 *  - `NOT NULL ON CONFLICT IGNORE` — the row is silently skipped;
 *  - any table with a `BEFORE INSERT` trigger, which can `raise(ignore)` the row
 *    or write a value itself.
 * Refusing those would refuse work that succeeds, the one direction §7 says a
 * gate must never fail in. So the exclusions are deliberately BROAD, and the cost
 * is the permitted one — a column left out simply keeps the old behaviour (the
 * store's own constraint fires at write, and the transaction rolls back):
 *  - ANY trigger on the table skips the whole table, rather than reading the
 *    trigger's body;
 *  - ANY `ON CONFLICT` text in the CREATE statement skips the whole table — it
 *    also matches a `UNIQUE … ON CONFLICT` clause, or the words inside a string
 *    literal, and that is fine;
 *  - a SOLE `INTEGER` primary-key column is exempt, including the two shapes
 *    that are NOT a rowid alias and do refuse NULL (a `WITHOUT ROWID` table, and
 *    `PRIMARY KEY DESC`, which `pragma_table_info` reports identically). A
 *    member of a composite key is never an alias, so it is not exempt.
 * Narrowing any of these to "fix" the under-refusal would need proof that no
 * NULL-accepting shape slips into the refused set.
 */
function certainlyNotNull(
  columns: readonly { name: string; type: string; notNull: number; pk: number }[],
  createSql: string,
  hasTrigger: boolean,
): ReadonlySet<string> {
  if (hasTrigger || /\bon\s+conflict\b/i.test(createSql)) return new Set();
  // A rowid alias is the SOLE primary-key column. A member of a composite
  // `INTEGER` key is an ordinary column and refuses NULL — measured.
  const solePk = columns.filter((c) => c.pk > 0).length === 1;
  return new Set(
    columns
      .filter((c) => c.notNull === 1)
      .filter((c) => !(solePk && c.pk > 0 && c.type.trim().toUpperCase() === 'INTEGER'))
      .map((c) => c.name),
  );
}

/**
 * #1423 — one write slot per sqlite STORE in this process.
 *
 * The sink holds `begin immediate` across its between-batch yields, and
 * better-sqlite3's busy wait is SYNCHRONOUS (`SQLITE_BUSY_TIMEOUT_MS`). So a
 * second copy into the same store in the SAME process could never succeed by
 * waiting: its 250ms busy-wait freezes the event loop, the holder cannot reach
 * its next batch let alone its commit, and the second copy fails
 * `database is locked`. Measured: a parallel foreach (`batchCount: 3`) into one
 * file failed two of its three iterations, and two ordinary parallel Copy
 * branches failed the operator's demo run outright (retry defaults to 0).
 * Queuing here turns that into an ASYNC wait the holder is not frozen by.
 *
 * Process-wide, deliberately — not per run: two concurrent runs writing one
 * store collide exactly the same way. Another PROCESS writing the store is still
 * met by the busy timeout and reported `transient`, unchanged. So is a streaming
 * READER of the store in this process: it holds a shared lock across its awaits,
 * and a commit that meets it waits for it to drain — #1489, `commitWhenReadersDrain`.
 */
const storeWriteQueue = new KeyedQueue();

/**
 * The queue key: the file's identity, not its path.
 *
 * `confineStorePath` canonicalises the PARENT only, and a path string is not a
 * file: on a case-insensitive filesystem (macOS's default) `App.db` and `app.db`
 * are one file, and a hard link is one file under two names. SQLite's own locks
 * belong to the file, so the queue must too, or two spellings would collide just
 * as before. `dev:ino` is that identity. If `stat` fails the path is used — the
 * open just after it reports the real problem.
 */
async function storeLockKey(dbPath: string): Promise<string> {
  try {
    const s = await stat(dbPath, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return dbPath;
  }
}

/**
 * #1489 — `COMMIT`, retried asynchronously while a reader holds the store.
 *
 * In rollback-journal mode the commit needs EXCLUSIVE, which a reader's SHARED
 * lock blocks. A streaming reader in THIS process holds that lock across its
 * between-batch awaits, and a synchronous busy wait here would freeze the event
 * loop it needs to finish: the commit could only ever time out. So the busy wait
 * is dropped to 0 for the commit, and a `SQLITE_BUSY` is retried with a sleep
 * between tries, until `SQLITE_COMMIT_RETRY_MS`. A failed `COMMIT` leaves the
 * transaction open, so a retry is sound (measured). Any other error, a cancel,
 * or the budget running out throws; the caller rolls back.
 */
async function commitWhenReadersDrain(
  db: Database.Database,
  signal: AbortSignal | undefined,
): Promise<void> {
  db.pragma('busy_timeout = 0');
  const deadline = Date.now() + SQLITE_COMMIT_RETRY_MS;
  for (;;) {
    try {
      db.exec('commit');
      return;
    } catch (err) {
      const busy = (err as { code?: unknown } | null)?.code === 'SQLITE_BUSY';
      if (!busy || Date.now() >= deadline) throw err;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, SQLITE_COMMIT_RETRY_PAUSE_MS));
    if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
  }
}

/**
 * A read-write open of a sqlite store, holding the store's place in
 * `storeWriteQueue` (#1423): the path confined to the connection's roots, the
 * file required to exist, and the busy timeout. The caller closes `db` and then
 * calls `release`, in that order, so the next writer finds SQLite's own lock
 * already free. #1600 OR41 C10a — shared by the copy sink and Script, so the
 * two queue on one lock.
 */
export async function openSqliteWriter(
  cfg: { roots: readonly string[]; path: string },
  signal: AbortSignal | undefined,
  abortMessage: string,
): Promise<{ db: Database.Database; release: () => void }> {
  const dbPath = await confineStorePath(cfg.roots, cfg.path);

  if (signal?.aborted) throw new DatasetIoError('cancelled', abortMessage);

  // `acquire` rejects for one reason only — the signal aborted while queued.
  // Checked rather than assumed, so a future rejection of another kind is not
  // reported as a cancel.
  let release: () => void;
  try {
    release = await storeWriteQueue.acquire(await storeLockKey(dbPath), signal);
  } catch (err) {
    if (signal?.aborted) throw new DatasetIoError('cancelled', abortMessage);
    throw err;
  }

  try {
    const db = new Database(dbPath, { fileMustExist: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    return { db, release };
  } catch (err) {
    release();
    throw storeFailure(err, `cannot open the sqlite database at '${cfg.path}'`);
  }
}

/**
 * The databases attached to `db` beyond `main` and `temp`. Authored SQL that
 * attached one would have stepped outside the connection's roots, so the
 * callers that run authored SQL (a Pre-copy script, a Script block) fail when
 * this is not empty. #1600 OR41 C10a — lifted out of the Pre-copy script.
 */
export function attachedDatabases(db: Database.Database): string[] {
  return db
    .prepare('select name from pragma_database_list')
    .all()
    .map((r) => (r as { name: string }).name)
    .filter((name) => name !== 'main' && name !== 'temp');
}

/** A sink table's quoted name: bare in `main`, schema-qualified otherwise. */
function qualifiedSqliteTable(schema: string, table: string): string {
  return schema === 'main'
    ? quoteIdentifier(table, 'table')
    : `${quoteIdentifier(schema, 'schema')}.${quoteIdentifier(table, 'table')}`;
}

/**
 * Empty the table inside the copy transaction, one `COPY_BATCH_ROWS` batch per
 * statement, yielding to the event loop between batches (§9).
 *
 * The batches walk a rowid, so they need one. A WITHOUT ROWID table has none —
 * `rowid IN (…)` would not even prepare — and a table with its own columns named
 * `rowid`, `_rowid_` and `oid` has every alias shadowed. Both keep the single
 * statement, which is correct and only unbatched. Cascades and delete triggers
 * fire per batch exactly as they would for the one statement.
 */
async function deleteAllRows(
  db: Database.Database,
  schema: string,
  described: { name: string; columns: string[] },
  qualified: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const info = db
    .prepare('SELECT wr FROM pragma_table_list(?) WHERE schema = ?')
    .get(described.name, schema) as { wr: number } | undefined;
  const taken = new Set(described.columns.map((c) => c.toLowerCase()));
  const alias = ['rowid', '_rowid_', 'oid'].find((a) => !taken.has(a));
  if (info === undefined || info.wr !== 0 || alias === undefined) {
    db.prepare(`DELETE FROM ${qualified}`).run();
    return;
  }
  const batch = db.prepare(
    `DELETE FROM ${qualified} WHERE ${alias} IN (SELECT ${alias} FROM ${qualified} LIMIT ${COPY_BATCH_ROWS})`,
  );
  while (batch.run().changes >= COPY_BATCH_ROWS) {
    await yieldToEventLoop();
    if (signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
  }
}

/** The `table` dataset config of a SINK, or a refusal. */
function sinkTargetFor(
  datasetKind: DatasetKind,
  datasetConfig: Record<string, unknown>,
): { schema: string; table: string } {
  if (datasetKind === 'query') {
    throw new DatasetIoError(
      'permanent',
      'a `query` dataset is a SELECT and has no insert target, so it cannot be a copy sink',
    );
  }
  if (datasetKind !== 'table') {
    throw new DatasetIoError(
      'permanent',
      `no sink writer exists for the '${datasetKind}' dataset kind yet`,
    );
  }
  // A SQLite "schema" is an ATTACHed database, and this connector attaches
  // nothing — so an unqualified dataset means `main`. A different name reaches
  // `pragma_table_info`, which refuses it with "unknown database". Shared with
  // the address resolver so the gate and the writer cannot disagree about which
  // table a dataset names.
  return parseTableTarget(datasetConfig);
}

/**
 * #1600 OR41 C3a — Upsert's statements, prepared once per copy.
 *
 * A row whose keys match is UPDATEd, otherwise INSERTed. The match is a SELECT
 * rather than "UPDATE, then INSERT when it changed nothing", because a BEFORE
 * UPDATE trigger's `raise(ignore)` reports 0 changes and would turn an existing
 * row into a duplicate. It runs per row, so explicit Key columns with no index
 * scan the table for every row: #1126's bound, here for the lookup.
 *
 * No unique constraint is needed on the keys, and `INSERT … ON CONFLICT` is not
 * used because it requires one that matches them exactly. A key repeated in the
 * source is applied row by row, so the last one wins and `rowsWritten` counts
 * each write (an insert, then its updates).
 */
function prepareUpsert(
  db: Database.Database,
  qualified: string,
  columns: readonly SinkColumn[],
  table: UpsertKeyTarget,
): {
  keys: SinkColumn[];
  nonKeys: SinkColumn[];
  exists: Database.Statement;
  update: Database.Statement | null;
} {
  const keys = resolveUpsertKeys({ ...table, mapped: columns });
  const nonKeys = columns.filter((c) => !keys.includes(c));
  const where = keys.map((k) => `${quoteStoreIdentifier(k.actual)} = ?`).join(' AND ');
  return {
    keys,
    nonKeys,
    exists: db.prepare(`SELECT 1 FROM ${qualified} WHERE ${where} LIMIT 1`),
    // Every mapped column a key: an existing row has nothing to update.
    update:
      nonKeys.length === 0
        ? null
        : db.prepare(
            `UPDATE ${qualified} SET ${nonKeys
              .map((c) => `${quoteStoreIdentifier(c.actual)} = ?`)
              .join(', ')} WHERE ${where}`,
          ),
  };
}

/**
 * #1600 OR41 C3b — run a copy's Pre-copy script on the open write transaction.
 *
 * The allow-list (`PRE_COPY_SCRIPT_STATEMENTS`) is what keeps this sink inside
 * the connection's roots now that it runs authored SQL; `prepare` refuses a
 * second statement, so the word checked is the statement run. The tripwire
 * after it costs one pragma read: an attached database would mean the list let
 * through something it should not, so the copy fails and rolls back before it
 * writes a row into a schema outside the roots.
 * It has no test of its own, by design: past the allow-list nothing reaches it.
 * The C3b PR's mutation run (allow-list disabled) is its evidence.
 *
 * Synchronous, like every statement here: a script that runs long blocks the
 * event loop for its duration and a cancel is seen only after it (the reader's
 * hazard, and #1126's for a large DELETE).
 */
function runSqlitePreCopyScript(db: Database.Database, script: PreCopyScript): void {
  const refusal = preCopyScriptRefusal(script, 'sqlite');
  if (refusal !== null) throw new DatasetIoError('permanent', refusal);
  try {
    const statement = db.prepare(script.sql);
    const parameters = usedSqliteParameters(script);
    if (parameters === undefined) statement.run();
    else statement.run(parameters);
  } catch (err) {
    throw storeFailure(err, 'the Pre-copy script failed');
  }
  const attached = attachedDatabases(db);
  if (attached.length > 0) {
    throw new DatasetIoError(
      'permanent',
      `the Pre-copy script attached a database (${attached.join(', ')}), which a copy sink never may`,
    );
  }
}

/**
 * #1600 OR41 C6d-1 — the store's reason when a row is incompatible with the
 * sink, or `null` when the failure is not the row's and must fail the copy.
 *
 * Every SQLITE_CONSTRAINT code but a trigger's: a duplicate key, NOT NULL,
 * CHECK, an immediate foreign key and a STRICT table's datatype, plus
 * SQLITE_MISMATCH (a non-integer rowid) and SQLITE_TOOBIG. Their messages name
 * the table, column or CHECK expression and never the value (measured, as
 * `UNIQUE constraint failed: sink.id`), so no row data reaches the log. A
 * trigger's RAISE(ABORT) is the author's own refusal and fails the copy, as
 * PostgreSQL's RAISE EXCEPTION (P0001) does, so the two stores agree.
 */
function incompatibleRowReason(err: unknown): string | null {
  const code = (err as { code?: unknown } | undefined)?.code;
  if (typeof code !== 'string' || code === 'SQLITE_CONSTRAINT_TRIGGER') return null;
  const primary = primarySqliteCode(code);
  if (
    primary !== 'SQLITE_CONSTRAINT' &&
    primary !== 'SQLITE_MISMATCH' &&
    primary !== 'SQLITE_TOOBIG'
  ) {
    return null;
  }
  return err instanceof Error ? err.message : code;
}

/**
 * Write batches of mapped rows into a `table` dataset on a `sqlite` store —
 * §4's atomic sink, and the consumer that finally makes `config.writable` mean
 * something.
 *
 * **ONE transaction, committed once (§4.1).** `BEGIN IMMEDIATE` … inserts …
 * `COMMIT`, with a `ROLLBACK` on every failure path including cancel. That is
 * the SQL equivalent of what `fs.ts`'s `atomicReplace` does for file sinks
 * (temp file + `rename`), and it is what makes a copy safely retryable: §4's
 * measured trap is that `retryEligible` consults only `kind === 'transient'` and
 * never `idempotent`, so a copy that dies at row 500,000 IS retried from row 0.
 * That retry is only safe because this transaction guarantees the first attempt
 * left nothing behind. Consequently the sink reports
 * `partialWritePossible: false`, and §4.2's downgrade does not apply — except in
 * the one case where the rollback itself failed, which is the only state this
 * code cannot prove clean.
 *
 * A staging table was the alternative §4 also allows. It is not used: it means
 * creating a real named object in the operator's database (collision surface, a
 * leaked table if the process dies, and DDL inside a confinement model that has
 * so far executed only SELECT), and it is not even expressible for `append`.
 *
 * **The operational consequence, stated rather than discovered.** The copy holds
 * the store's write lock for its whole duration, so two copies into one store
 * serialise. In THIS process they queue on `storeWriteQueue` (#1423) and both
 * land; the queued one shows as running while it waits — it is past
 * `node.dispatched`, holding one of the executor's adapter slots (`limit` in
 * `run/executor.ts`) — and can be cancelled while queued. A writer in ANOTHER process
 * still makes the loser get `SQLITE_BUSY` → `transient` → a retry from row 0.
 * `BEGIN IMMEDIATE` front-loads that contention so it is reported before any
 * work is done. A `COMMIT` blocked by a reader in this process is retried until
 * the reader drains (#1489); the copy is still not immune to a busy `COMMIT`
 * from another process's reader, which is measurable in rollback-journal mode (the default for an operator's database —
 * this sink deliberately does not mutate their `journal_mode`, which would be a
 * persistent side effect on someone else's file).
 *
 * **`overwrite` deletes inside the transaction**, so a failure restores the rows
 * it was replacing and a zero-row source legitimately empties the table. Note
 * that better-sqlite3 enables `foreign_keys` by default, so a `DELETE` from a
 * parent table CASCADEs per the operator's own schema; that is their declared
 * intent and is left alone, but it is not visible in `rowsWritten`.
 *
 * **`truncate` is that same DELETE** (SQLite has no TRUNCATE), and **`upsert`**
 * matches each row on its keys before writing it: `prepareUpsert` (C3a).
 *
 * `db.transaction()` is deliberately NOT used: it is synchronous-only, so it
 * cannot span the `await` this function needs between batches (§9's yield).
 * Measured: an explicit `begin`/`commit` pair does span one, and `inTransaction`
 * is still true across it.
 */
export async function writeSqliteDatasetRows(
  write: SqliteDatasetWrite,
  batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
): Promise<SqliteWriteResult> {
  if (write.columns.length === 0) {
    throw new DatasetIoError('permanent', 'a copy sink needs at least one mapped column');
  }
  // #1600 OR41 C6d-1 — before the write lock, the Pre-copy script and the
  // overwrite's DELETE, as the config refuses it (a `${}` mode reaches here).
  if (write.onRowRejected != null && write.mode === 'upsert') {
    throw new DatasetIoError('permanent', SKIP_INCOMPATIBLE_UPSERT_REFUSAL);
  }
  // #1600 OR41 C6e-1 — Verify after copy, refused with Upsert on the same terms.
  if (write.verifyBeforeCommit != null && write.mode === 'upsert') {
    throw new DatasetIoError('permanent', VERIFY_CONSISTENCY_UPSERT_REFUSAL);
  }

  // §8: the stored connection is not assumed well-formed — `routes/connections.ts`
  // runs no per-kind validation on write, so any shape is storable.
  const cfg = sqliteConnectionConfigSchema.safeParse(write.connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid sqlite connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }

  // THE `writable` GATE. Fail-closed, as the config field's own docstring
  // promises: absent means "nobody declared this store writable", which
  // withholds a permission rather than granting one. `writable` is also in
  // `CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`, so no dispatch-time parameter can
  // turn a read-only store into a sink.
  if (cfg.data.writable !== true) {
    throw new DatasetIoError(
      'permanent',
      'this sqlite connection is not marked `writable`, so it cannot be a copy sink',
    );
  }

  const target = sinkTargetFor(write.datasetKind, write.datasetConfig);
  const { db, release } = await openSqliteWriter(cfg.data, write.signal, 'dataset write aborted');

  try {
    let rowsWritten = 0;
    try {
      // The lock comes BEFORE the pre-flight so the §7 gate cannot be read
      // through a snapshot another writer then changes: a concurrent
      // `ALTER TABLE` between describing the sink and the first insert would be
      // a live TOCTOU on exactly the check that exists to prevent it.
      db.exec('begin immediate');

      // #1600 OR41 C3c — under the write lock, so no other copy can create it
      // between the check and the create, and inside the transaction, so a
      // failed copy undoes it. BEFORE the Pre-copy script, which may alter the
      // new table, and before the describe, which then finds it.
      if (write.autoCreate != null) {
        db.exec(
          autoCreateTableSql(
            'sqlite',
            { qualified: qualifiedSqliteTable(target.schema, target.table), names: [] },
            write.autoCreate,
          ),
        );
      }

      // #1600 OR41 C3b — under the write lock and BEFORE the describe, so a
      // script that alters the table is described as it now is, and inside the
      // transaction, so a failed copy undoes it.
      if (write.preCopyScript != null) {
        runSqlitePreCopyScript(db, write.preCopyScript);
        if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
      }

      const described = describeSinkTable(db, target.schema, target.table);
      if (!described.ok) throw new DatasetIoError('permanent', described.reason);
      const columns = resolveSinkColumns(write.columns, described.columns);
      // #1162 — the store's own NOT NULL, under the lock, before the overwrite's
      // DELETE and before the first row: the same rule the dispatch rung runs
      // against the dataset's declaration, now against the real schema.
      const nullRefusal = refuseNullOnNonNullable(write.nullOnError, {
        kind: 'store',
        resolved: columns,
        notNullActual: described.notNull,
      });
      if (nullRefusal !== null) throw new DatasetIoError('permanent', nullRefusal);

      // The store's own spelling from the describe, where the create above used
      // the dataset's.
      const qualified = qualifiedSqliteTable(target.schema, described.name);

      if (!(COPY_WRITE_MODES as readonly string[]).includes(write.mode)) {
        // `mode` is typed, so this is unreachable from in-repo callers — but an
        // unrecognised value silently behaving like `append` is the wrong
        // failure mode for the field that decides whether the operator's
        // existing rows survive.
        throw new DatasetIoError('permanent', `unknown copy write mode '${String(write.mode)}'`);
      }
      if (write.mode === 'overwrite' || write.mode === 'truncate') {
        // Inside the transaction, so a later failure restores these rows.
        // `truncate` is this same DELETE: SQLite has no TRUNCATE, and a DELETE
        // with no WHERE is its truncate optimisation (C3a). So unlike postgres
        // it cascades per the schema's ON DELETE and fires delete triggers.
        //
        // #1126 — in COPY_BATCH_ROWS-row statements with a yield between them
        // (§9). SQLite's truncate optimisation makes one statement cheap on a
        // plain table, but better-sqlite3 enables `foreign_keys` by default and
        // that optimisation is off once the sink is an FK parent (measured,
        // ~198ms per 1,000,000 rows): a synchronous stall that grows with row
        // count.
        await deleteAllRows(db, target.schema, described, qualified, write.signal);
      }

      const insert = db.prepare(
        `INSERT INTO ${qualified} (${columns.map((c) => quoteStoreIdentifier(c.actual)).join(', ')})` +
          ` VALUES (${columns.map(() => '?').join(', ')})`,
      );

      const upsert =
        write.mode === 'upsert'
          ? prepareUpsert(db, qualified, columns, {
              keyColumns: write.keyColumns ?? [],
              tableColumns: described.columns,
              primaryKey: described.primaryKey,
              table: target.table,
            })
          : null;

      const insertRow = (row: Record<string, SinkValue>): number =>
        insert.run(columns.map((column) => bindValue(row[column.mapped], column.mapped))).changes;
      // #1600 OR41 C6d-1 — Skip incompatible rows' statements, prepared once.
      const skipper =
        write.onRowRejected == null
          ? null
          : {
              report: write.onRowRejected,
              savepoint: db.prepare('SAVEPOINT studio_copy_row'),
              release: db.prepare('RELEASE studio_copy_row'),
              rollbackTo: db.prepare('ROLLBACK TO studio_copy_row'),
            };

      let first = true;
      let rowNumber = 0;
      for await (const batch of batches) {
        // Cancellation and the yield are BOTH at the batch boundary (§9, §10).
        if (!first) await yieldToEventLoop();
        if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
        first = false;

        for (const [position, row] of batch.entries()) {
          rowNumber += 1;
          if (skipper !== null) {
            // #1600 OR41 C6d-1 — one savepoint per row, so a rejected row is
            // undone whole (a `FAIL` conflict and a BEFORE trigger's writes
            // included), where a statement's own ABORT would not undo those.
            skipper.savepoint.run();
            try {
              rowsWritten += insertRow(row);
              skipper.release.run();
            } catch (err) {
              // FIRST, before any ROLLBACK TO: a trigger's RAISE(ROLLBACK) has
              // ended the whole transaction (measured), so the savepoint is
              // gone and the next row would insert in autocommit.
              if (!db.inTransaction) throw err;
              const reason = incompatibleRowReason(err);
              if (reason === null) throw err;
              skipper.rollbackTo.run();
              skipper.release.run();
              skipper.report(position, reason);
            }
            continue;
          }
          if (upsert !== null) {
            refuseNullKey(row, upsert.keys, rowNumber);
            const keyValues = upsert.keys.map((k) => bindValue(row[k.mapped], k.mapped));
            if (upsert.exists.get(keyValues) !== undefined) {
              // The store's own count, as for an insert (#1270): every row the
              // keys match, so a non-unique key updates each of its rows.
              if (upsert.update !== null) {
                rowsWritten += upsert.update.run([
                  ...upsert.nonKeys.map((c) => bindValue(row[c.mapped], c.mapped)),
                  ...keyValues,
                ]).changes;
              }
              continue;
            }
          }
          // #1270 — the store's own count, not one per statement executed. A
          // BEFORE trigger's `raise(ignore)` or an `ON CONFLICT IGNORE` clause
          // discards the row and reports 0 (measured); counting the statement
          // would report a row as moved that the store never kept. `changes` is
          // the outer INSERT's alone — an AFTER trigger's own writes do not
          // inflate it (measured, and pinned by a test).
          rowsWritten += insertRow(row);
        }
        write.onBatch?.(rowsWritten);
      }

      if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
      // #1600 OR41 C6e-1 — inside the transaction, so a failed check unwinds
      // the rows, an Overwrite's DELETE, the Pre-copy script and an Auto-create.
      // Permanent: a retry reads the same rows into the same store.
      const unverified = write.verifyBeforeCommit?.(rowsWritten) ?? null;
      if (unverified !== null) throw new DatasetIoError('permanent', unverified);
      await commitWhenReadersDrain(db, write.signal);
    } catch (err) {
      const failure = storeFailure(err, `the copy into '${target.table}' failed`);
      // Only NOW can the honest answer to "did anything land?" be given. A
      // blanket swallowed rollback would report `partialWritePossible: false`
      // unconditionally — fail-open in the one place §4.2 exists.
      let unwound = true;
      if (db.inTransaction) {
        try {
          db.exec('rollback');
        } catch {
          unwound = false;
        }
      }
      if (unwound) throw failure;
      // §4.2 is APPLIED here, not merely reported. Carrying `transient` out
      // alongside `partialWritePossible: true` would be the fail-open this whole
      // section exists to prevent: `retryEligible` reads only `kind`, so a
      // `SQLITE_BUSY` whose rollback also failed would be retried from row 0
      // into a table that may already hold some of these rows. The fact and the
      // verdict travel together, and the caller does not have to remember to
      // combine them.
      throw new DatasetIoError(
        classifySinkFailure({ kind: failure.kind, partialWritePossible: true }),
        `${failure.message} — and the rollback FAILED, so rows may have landed in '${target.table}'`,
        { cause: err, partialWritePossible: true },
      );
    }
    return { rowsWritten };
  } finally {
    try {
      // Measured: `close()` with an open transaction rolls it back, so this is
      // also the backstop for a throw that escaped the handler above.
      db.close();
    } catch {
      // Never let a close failure replace the outcome the caller is unwinding with.
    }
    // AFTER close, so the next writer finds SQLite's own lock already free.
    release();
  }
}
