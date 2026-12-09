import mysql, { type SqlValue } from 'mysql2';
import {
  COPY_WRITE_MODES,
  datasetConfigSchema,
  formatZodIssues,
  mysqlConnectionConfigSchema,
  SKIP_INCOMPATIBLE_UPSERT_REFUSAL,
  VERIFY_CONSISTENCY_UPSERT_REFUSAL,
  tableDatasetConfigSchema,
  type CopyWriteMode,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { classifySinkFailure } from './error-kind.js';
import { yieldToEventLoop } from './scheduling.js';
import type { AutoCreateColumn } from './auto-create-table.js';
import type { PreCopyScript } from './pre-copy-script.js';
import {
  refuseNullKey,
  refuseNullOnNonNullable,
  resolveSinkColumns,
  resolveUpsertKeys,
  type SinkColumn,
} from './sink-columns.js';
import type { SinkValue } from './sqlite-sink.js';
import { unknownCommitMessage } from './postgres-session.js';
import {
  mysqlReadFailure,
  mysqlStatementTimeoutMsOf,
  notAMysqlKind,
  openMysqlSession,
  qualifiedMysqlTable,
  quoteMysqlIdentifier,
  type MysqlClient,
  type MysqlClientFactory,
  type MysqlQueryResult,
} from './mysql-session.js';

/**
 * #1406 OR15 S4c — the mysql copy SINK: Append, Overwrite and (S4c-2) Upsert
 * into a table.
 *
 * It keeps `writePostgresDatasetRows`' contract, so a refusal reads the same
 * whichever store made it: the `writable` gate, one transaction committed once,
 * the §7 gate against the table's own columns before the first row, Skip
 * incompatible rows and Verify after copy. Where MySQL differs, the place says so.
 *
 * Not yet, each refused with a sentence before a session opens: Auto-create and
 * a Pre-copy script (a later slice). Truncate then insert is
 * refused for good, for the reason `TRUNCATE_REFUSAL` gives.
 */

export interface MysqlDatasetWrite {
  readonly createClient: MysqlClientFactory;
  /** The `mysql` connection's stored config — re-parsed here, never trusted. */
  readonly connectionConfig: Record<string, unknown>;
  /** The SINK connection's password (`runActivity`'s `sinkSecret`). */
  readonly secret: string | null;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  /** The sink columns this copy writes, matched case-insensitively (§7). */
  readonly columns: readonly string[];
  /** Mapped sink names whose row sets `onError: 'null'` (#1162). */
  readonly nullOnError: readonly string[];
  readonly mode: CopyWriteMode;
  readonly keyColumns?: readonly string[];
  readonly preCopyScript?: PreCopyScript | null;
  readonly autoCreate?: readonly AutoCreateColumn[] | null;
  /** Skip incompatible rows: a rejected row's position in its batch and why. */
  readonly onRowRejected?: ((position: number, reason: string) => void) | null;
  /** Verify after copy: run before COMMIT with the store's count. */
  readonly verifyBeforeCommit?: ((rowsWritten: number) => string | null) | null;
  readonly signal?: AbortSignal;
  /** The running total after each statement; progress, not committed truth. */
  readonly onBatch?: (rowsWritten: number) => void;
}

/**
 * The session's SQL mode, set before anything else the writer sends.
 *
 * - `STRICT_ALL_TABLES`: a value the column cannot hold is an ERROR. Without
 *   it MySQL stores `'x'` in an INT as 0 with a warning, which is data loss
 *   no count would show.
 * - No `NO_BACKSLASH_ESCAPES`: the values are escaped by `mysql2` (`format`),
 *   which writes a quote as `\'`. Under that mode a backslash is an ordinary
 *   character, so the escaping would break. Naming the whole mode, rather than
 *   adding to the server's, is what guarantees it is absent.
 * - The rest is MySQL 8's default without `ONLY_FULL_GROUP_BY`, which no
 *   statement here needs. MariaDB accepts every name.
 */
export const MYSQL_SINK_SQL_MODE =
  'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

/**
 * Why the values are escaped by the driver and not bound to a prepared
 * statement: a prepared statement is limited to 65535 placeholders, and the
 * text a multi-row INSERT carries is bounded by `max_allowed_packet` anyway.
 * `format` writes each value as a literal (a quoted, escaped string, a number,
 * `NULL`, `X'…'` for bytes), safe under the session's SQL mode above.
 *
 * A statement is cut at this many bytes of tuples, well under the smallest
 * default `max_allowed_packet` (4 MiB on MySQL 5.7). One row larger than the
 * server allows fails with the server's own words.
 */
const INSERT_BYTE_BUDGET = 1 << 20;

/** The storage engines that have transactions. Any other (MyISAM, MEMORY,
 * ARCHIVE, CSV, Aria) writes each row at once, so a failed copy could not
 * be undone. Compared case-insensitively. */
const TRANSACTIONAL_ENGINES: ReadonlySet<string> = new Set([
  'innodb',
  'ndbcluster',
  'ndb',
  'rocksdb',
  'tokudb',
]);

/**
 * MySQL's TRUNCATE is DDL: it commits the open transaction and cannot be rolled
 * back. A copy that failed after it would leave the table empty, so the copy
 * would no longer be all or nothing.
 */
const TRUNCATE_REFUSAL =
  "Truncate then insert is not offered on mysql: TRUNCATE commits at once there, so a failed copy could not restore the rows it removed; use Overwrite, which deletes them inside the copy's transaction";

/**
 * #1600 OR41 C6d-1 on mysql — the errors that are one row's data, by
 * `mysql2`'s code. Their SQLSTATEs do not single them out (a wrong value is
 * `HY000`), so the list is by name. A trigger's SIGNAL (`ER_SIGNAL_EXCEPTION`)
 * is not here and fails the copy, as it does on postgres. MySQL does not say
 * whether a listed error came from the row itself or from a trigger the row
 * fired, so a trigger's own duplicate key skips that row.
 */
const INCOMPATIBLE_ROW_CODES: ReadonlySet<string> = new Set([
  'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', // 1366: 'x' into an INT
  'ER_TRUNCATED_WRONG_VALUE', // 1292: a malformed date or time
  'ER_WARN_DATA_OUT_OF_RANGE', // 1264
  'ER_DATA_TOO_LONG', // 1406
  'ER_BAD_NULL_ERROR', // 1048: NULL into NOT NULL
  'ER_DUP_ENTRY', // 1062
  'ER_NO_REFERENCED_ROW', // 1216
  'ER_NO_REFERENCED_ROW_2', // 1452: a foreign key with no parent
  'ER_CHECK_CONSTRAINT_VIOLATED', // 3819
  'ER_DIVISION_BY_ZERO', // 1365
  'ER_INVALID_JSON_TEXT', // 3140
]);

/** Why the store rejected a row, or `null` when the failure is not the row's.
 * Built from the code only: the message quotes the value. */
function incompatibleRowReason(err: unknown): string | null {
  const e = err as { code?: unknown; errno?: unknown } | null;
  if (typeof e?.code !== 'string' || !INCOMPATIBLE_ROW_CODES.has(e.code)) return null;
  return typeof e.errno === 'number' ? `${String(e.errno)} ${e.code}` : e.code;
}

/** Whether a COMMIT's failure leaves its outcome unknown: the connection went
 * (a fatal error), so no server answer says whether it committed. A server
 * error (a deadlock at COMMIT, say) means it did not. */
function commitOutcomeUnknown(err: unknown): boolean {
  const e = err as { fatal?: unknown; sqlState?: unknown } | null;
  return e?.fatal === true || typeof e?.sqlState !== 'string';
}

function refuseUnbuilt(write: MysqlDatasetWrite): void {
  if (write.columns.length === 0) {
    throw new DatasetIoError('permanent', 'a copy sink needs at least one mapped column');
  }
  // The C6d-1 and C6e-1 refusals first, in postgres's order and words.
  if (write.onRowRejected != null && write.mode === 'upsert') {
    throw new DatasetIoError('permanent', SKIP_INCOMPATIBLE_UPSERT_REFUSAL);
  }
  if (write.verifyBeforeCommit != null && write.mode === 'upsert') {
    throw new DatasetIoError('permanent', VERIFY_CONSISTENCY_UPSERT_REFUSAL);
  }
  if (write.mode === 'truncate') throw new DatasetIoError('permanent', TRUNCATE_REFUSAL);
  if (write.preCopyScript != null) {
    throw new DatasetIoError(
      'permanent',
      'a Pre-copy script on a mysql sink is not built yet; remove it from this copy',
    );
  }
  if (write.autoCreate != null) {
    throw new DatasetIoError(
      'permanent',
      'Auto-create on a mysql sink is not built yet; create the table first and set Table option to Use existing',
    );
  }
}

function sinkTargetFor(
  datasetKind: DatasetKind,
  datasetConfig: Record<string, unknown>,
): { schema?: string; table: string } {
  if (datasetKind === 'query') {
    throw new DatasetIoError(
      'permanent',
      'a `query` dataset is a SELECT and has no insert target, so it cannot be a copy sink',
    );
  }
  if (datasetKind !== 'table') throw new DatasetIoError('permanent', notAMysqlKind(datasetKind));
  const outer = datasetConfigSchema('table').safeParse(datasetConfig);
  if (!outer.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid table dataset config: ${formatZodIssues(outer.error.issues)}`,
    );
  }
  const target = tableDatasetConfigSchema.parse(outer.data);
  // Refuses a name that is not an identifier before a session opens.
  qualifiedMysqlTable(target);
  return target;
}

interface DescribedSinkTable {
  readonly schema: string;
  readonly name: string;
  readonly columns: readonly { name: string; notNull: boolean; generated: boolean }[];
  /** A BEFORE INSERT trigger can set a NULL column before the NOT NULL check
   * (MySQL 5.7+), so `is_nullable` alone is evidence of nothing. */
  readonly fillsNulls: boolean;
}

/** `VIRTUAL GENERATED`, `STORED GENERATED` (MariaDB also `PERSISTENT`); not
 * MySQL 8's `DEFAULT_GENERATED`, a default expression that takes a value. */
const GENERATED_EXTRA = /\b(VIRTUAL|STORED|PERSISTENT) GENERATED\b/i;

/**
 * The sink table, as the write will name it.
 *
 * First `SELECT * FROM <table> LIMIT 0`, inside the transaction: it resolves the
 * name exactly as the INSERT will, refuses a missing table in this module's
 * words, and takes the table's metadata lock until COMMIT, so an ALTER cannot
 * change the table between this describe and the last row. Then the catalog,
 * by the resolved name: what the table is, its engine, its columns and whether
 * a BEFORE INSERT trigger may fill a NULL. `information_schema` reads take no
 * lock themselves; the SELECT already holds it.
 */
async function describeSinkTable(
  client: MysqlClient,
  target: { schema?: string; table: string },
  spelled: string,
  timeoutMs: number,
): Promise<DescribedSinkTable> {
  try {
    await client.query(`SELECT * FROM ${qualifiedMysqlTable(target)} LIMIT 0`, timeoutMs);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_DB_ERROR') {
      throw new DatasetIoError('permanent', `there is no table '${spelled}' in the store`);
    }
    throw err;
  }
  const tables = await client.query(
    mysql.format(
      'SELECT table_schema AS s, table_name AS t, table_type AS type, engine ' +
        'FROM information_schema.tables WHERE table_schema = COALESCE(?, DATABASE()) AND table_name = ?',
      [target.schema ?? null, target.table],
    ),
    timeoutMs,
  );
  const row = tables.rows[0];
  if (typeof row?.['s'] !== 'string' || typeof row['t'] !== 'string') {
    // The SELECT found it, so the catalog not naming it is a spelling the two
    // compare differently (`lower_case_table_names`). Refused, never guessed.
    throw new DatasetIoError(
      'permanent',
      `the store's catalog has no entry for '${spelled}', so its columns cannot be checked`,
    );
  }
  const schema = row['s'];
  const name = row['t'];
  if (row['type'] !== 'BASE TABLE') {
    const what =
      row['type'] === 'VIEW' || row['type'] === 'SYSTEM VIEW'
        ? 'a view'
        : `a '${String(row['type'])}'`;
    throw new DatasetIoError(
      'permanent',
      `'${spelled}' is ${what}, not a table, so it cannot be written to`,
    );
  }
  const engine = typeof row['engine'] === 'string' ? row['engine'] : '';
  if (!TRANSACTIONAL_ENGINES.has(engine.toLowerCase())) {
    throw new DatasetIoError(
      'permanent',
      `'${spelled}' uses the ${engine || 'unknown'} storage engine, which has no transactions, so a failed copy could not be undone; convert the table to InnoDB`,
    );
  }
  const columns = await client.query(
    mysql.format(
      'SELECT column_name AS name, is_nullable AS nullable, extra ' +
        'FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ' +
        'ORDER BY ordinal_position',
      [schema, name],
    ),
    timeoutMs,
  );
  const triggers = await client.query(
    mysql.format(
      'SELECT COUNT(*) AS n FROM information_schema.triggers ' +
        "WHERE event_object_schema = ? AND event_object_table = ? AND action_timing = 'BEFORE' " +
        "AND event_manipulation = 'INSERT'",
      [schema, name],
    ),
    timeoutMs,
  );
  return {
    schema,
    name,
    columns: columns.rows.map((c) => ({
      name: String(c['name']),
      notNull: c['nullable'] === 'NO',
      generated: GENERATED_EXTRA.test(String(c['extra'] ?? '')),
    })),
    fillsNulls: Number(triggers.rows[0]?.['n'] ?? 0) > 0,
  };
}

/** One value as `format` takes it. A `bigint` goes in as its exact digits
 * (`raw` is safe: they are digits and a sign); bytes as a Buffer (`X'…'`). */
function formatValue(value: SinkValue | undefined, column: string): SqlValue {
  if (value === undefined) {
    throw new DatasetIoError(
      'permanent',
      `no value was supplied for the sink column '${column}' (an absent value is refused, never written as NULL)`,
    );
  }
  if (typeof value === 'bigint') return mysql.raw(value.toString());
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

/** An Upsert's prepared state: its keys, and what ends every INSERT. */
interface MysqlUpsert {
  readonly keys: readonly SinkColumn[];
  readonly suffix: string;
}

interface IndexColumn {
  readonly name: string;
  readonly unique: boolean;
  /** `null` for an expression (a MySQL 8 functional index). */
  readonly column: string | null;
  /** The indexed prefix length, or `null` for the whole column. */
  readonly part: number | null;
}

/**
 * #1406 OR15 S4c-2 — set up an Upsert: resolve its keys, then check that
 * `INSERT … ON DUPLICATE KEY UPDATE` matches rows on exactly those keys.
 *
 * Why that statement, and what it needs. MySQL has no `MERGE`, and a staged
 * `UPDATE … JOIN` then `INSERT … SELECT` (postgres's route) would need a
 * temporary table built from the target, which keeps its NOT NULLs and so
 * refuses a NULL a BEFORE INSERT trigger would have filled. `ON DUPLICATE KEY
 * UPDATE` fires when a row meets ANY unique index, though, so two things are
 * refused before the first row:
 * - no unique index (the primary key counts) on exactly the Key columns, as a
 *   set: without one a matching row would be inserted again. An index on a
 *   column prefix (`part`) is uniqueness of the prefix, not the column.
 * - any other unique index: a row meeting it would update the row IT matches,
 *   one the Key columns do not.
 *
 * A key repeated in one statement is applied in order, so the last row wins,
 * as on postgres.
 */
async function prepareUpsert(
  client: MysqlClient,
  described: DescribedSinkTable,
  columns: readonly SinkColumn[],
  keyColumns: readonly string[],
  spelled: string,
  timeoutMs: number,
): Promise<MysqlUpsert> {
  const result = await client.query(
    mysql.format(
      'SELECT index_name AS name, non_unique AS nonUnique, column_name AS col, sub_part AS part ' +
        'FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? ' +
        'ORDER BY index_name, seq_in_index',
      [described.schema, described.name],
    ),
    timeoutMs,
  );
  const entries: IndexColumn[] = result.rows.map((r) => ({
    name: String(r['name']),
    unique: Number(r['nonUnique']) === 0,
    column: typeof r['col'] === 'string' ? r['col'] : null,
    part: r['part'] == null ? null : Number(r['part']),
  }));
  const unique = new Map<string, IndexColumn[]>();
  for (const entry of entries.filter((e) => e.unique)) {
    unique.set(entry.name, [...(unique.get(entry.name) ?? []), entry]);
  }
  const keys = resolveUpsertKeys({
    keyColumns,
    tableColumns: described.columns.map((c) => c.name),
    primaryKey: (unique.get('PRIMARY') ?? []).map((e) => e.column ?? ''),
    table: spelled,
    mapped: columns,
  });
  const keySet = new Set(keys.map((k) => k.actual));
  const covers = (index: readonly IndexColumn[]): boolean =>
    index.length === keySet.size &&
    index.every((e) => e.part === null && e.column !== null && keySet.has(e.column));
  const names = (list: readonly string[]): string => list.map((n) => `'${n}'`).join(', ');
  const match = [...unique.entries()].find(([, index]) => covers(index));
  if (match === undefined) {
    throw new DatasetIoError(
      'permanent',
      `Upsert on mysql matches rows through a unique index, and '${spelled}' has no unique ` +
        `index on exactly (${names(keys.map((k) => k.actual))}); add one, or set Key columns ` +
        "to an existing unique index's columns",
    );
  }
  const other = [...unique.entries()].find(([name]) => name !== match[0]);
  if (other !== undefined) {
    const [name, index] = other;
    const on = index.some((e) => e.column === null)
      ? 'an expression'
      : names(index.map((e) => e.column ?? ''));
    throw new DatasetIoError(
      'permanent',
      `Upsert on mysql updates a row that meets any unique index, and '${spelled}' also has ` +
        `the unique index '${name}' on (${on}), so a row could update a row its Key columns ` +
        'do not match; use Append or Overwrite, or drop that index',
    );
  }
  const q = (c: SinkColumn): string => quoteMysqlIdentifier(c.actual, 'column');
  const nonKeys = columns.filter((c) => !keySet.has(c.actual));
  // Every mapped column a key: an existing row has nothing to update, and the
  // statement still needs an assignment.
  const assignments =
    nonKeys.length === 0
      ? `${q(columns[0] as SinkColumn)} = ${q(columns[0] as SinkColumn)}`
      : nonKeys.map((c) => `${q(c)} = VALUES(${q(c)})`).join(', ');
  return { keys, suffix: ` ON DUPLICATE KEY UPDATE ${assignments}` };
}

const RECORDS_INFO = /^Records:\s*(\d+)\b/;

/**
 * The store's count of the rows one Upsert statement took (#1270): each was
 * inserted or updated a row. Not `affectedRows`, which counts an inserted row
 * once, an updated row twice and an unchanged row not at all, so it cannot be
 * split. MySQL's info text says `Records: N` for a statement of several rows;
 * for one row it sends none, and any count it does send means the row was
 * taken. Anything else is refused, never guessed.
 */
function upsertCountOf(result: MysqlQueryResult, tuples: number, spelled: string): number {
  const records = RECORDS_INFO.exec(result.info ?? '');
  if (records !== null) return Number(records[1]);
  if (tuples === 1 && typeof result.affectedRows === 'number') return 1;
  throw new DatasetIoError(
    'permanent',
    `the store did not report a row count for the Upsert into '${spelled}'`,
  );
}

/**
 * Write batches of mapped rows into a `table` dataset on a `mysql` store.
 *
 * **One transaction, committed once (§4.1)**: `START TRANSACTION` … `COMMIT`,
 * with a `ROLLBACK` on every failure path, so `partialWritePossible` is false
 * and a retry from row 0 is safe. The engine gate in `describeSinkTable` is
 * what makes that true: a MyISAM table would keep every row written before
 * the failure.
 *
 * **Overwrite deletes inside the transaction**, so a failure restores the rows.
 * Two Overwrites into one table do not interleave: InnoDB's DELETE locks every
 * row it removes (and, under REPEATABLE READ, the gaps between them) until
 * COMMIT, so the second waits for the first and then removes its rows. Postgres
 * needs an `EXCLUSIVE` table lock for that; MySQL's `LOCK TABLES` would commit
 * the transaction, so the row locks are the mechanism here. Append takes no
 * lock beyond the INSERT's own, as on postgres.
 *
 * **Upsert (S4c-2)** is each INSERT with `ON DUPLICATE KEY UPDATE`, on the
 * terms `prepareUpsert` checks, inside the same one transaction.
 *
 * **A failed statement does not end the transaction** on MySQL, unlike
 * postgres: InnoDB undoes the one statement. So Skip incompatible rows needs
 * no savepoint: the failed statement is gone, and its rows are replayed one by
 * one, each rejected row skipped.
 */
export async function writeMysqlDatasetRows(
  write: MysqlDatasetWrite,
  batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
): Promise<{ readonly rowsWritten: number }> {
  refuseUnbuilt(write);
  const cfg = mysqlConnectionConfigSchema.safeParse(write.connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid mysql connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  // Fail-closed: absent means nobody declared the store writable.
  if (cfg.data.writable !== true) {
    throw new DatasetIoError(
      'permanent',
      'this mysql connection is not marked `writable`, so it cannot be a copy sink',
    );
  }
  const target = sinkTargetFor(write.datasetKind, write.datasetConfig);
  const spelled = target.schema === undefined ? target.table : `${target.schema}.${target.table}`;
  if (!(COPY_WRITE_MODES as readonly string[]).includes(write.mode)) {
    throw new DatasetIoError('permanent', `unknown copy write mode '${String(write.mode)}'`);
  }
  if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');

  const timeoutMs = mysqlStatementTimeoutMsOf(cfg.data);
  const client = await openMysqlSession(
    write.createClient,
    write.connectionConfig,
    write.secret,
    'cannot reach the mysql server to write the sink',
  );
  try {
    let rowsWritten = 0;
    let inTransaction = false;
    try {
      await client.query(`SET SESSION sql_mode = '${MYSQL_SINK_SQL_MODE}'`, timeoutMs);
      await client.query('START TRANSACTION', timeoutMs);
      inTransaction = true;

      const described = await describeSinkTable(client, target, spelled, timeoutMs);
      const columns = resolveSinkColumns(
        write.columns,
        described.columns.map((c) => c.name),
      );
      refuseGeneratedColumns(columns, described.columns);
      const nullRefusal = refuseNullOnNonNullable(write.nullOnError, {
        kind: 'store',
        resolved: columns,
        notNullActual: described.fillsNulls
          ? new Set()
          : new Set(described.columns.filter((c) => c.notNull).map((c) => c.name)),
      });
      if (nullRefusal !== null) throw new DatasetIoError('permanent', nullRefusal);

      // The catalog's spelling from here on, as postgres names the resolved relation.
      const writeTarget = qualifiedMysqlTable({ schema: described.schema, table: described.name });
      if (write.mode === 'overwrite') await client.query(`DELETE FROM ${writeTarget}`, timeoutMs);
      const upsert =
        write.mode === 'upsert'
          ? await prepareUpsert(
              client,
              described,
              columns,
              write.keyColumns ?? [],
              spelled,
              timeoutMs,
            )
          : null;
      const insertSuffix = upsert?.suffix ?? '';

      const insertPrefix =
        `INSERT INTO ${writeTarget} ` +
        `(${columns.map((c) => quoteMysqlIdentifier(c.actual, 'column')).join(', ')}) VALUES `;
      const placeholders = `(${columns.map(() => '?').join(', ')})`;
      const onRowRejected = write.onRowRejected ?? null;

      const countOf = (result: MysqlQueryResult): number => {
        // #1270 — the store's count of what landed, never the tuples sent.
        if (typeof result.affectedRows !== 'number') {
          throw new DatasetIoError(
            'permanent',
            `the store did not report a row count for the INSERT into '${spelled}'`,
          );
        }
        return result.affectedRows;
      };

      let tuples: string[] = [];
      let positions: number[] = [];
      let bytes = 0;

      const flush = async (): Promise<void> => {
        if (tuples.length === 0) return;
        try {
          const result = await client.query(
            insertPrefix + tuples.join(', ') + insertSuffix,
            timeoutMs,
          );
          rowsWritten +=
            upsert === null ? countOf(result) : upsertCountOf(result, tuples.length, spelled);
        } catch (err) {
          if (onRowRejected === null || incompatibleRowReason(err) === null) throw err;
          // The failed statement is undone; replay it a row at a time.
          for (const [i, tuple] of tuples.entries()) {
            if (write.signal?.aborted) {
              throw new DatasetIoError('cancelled', 'dataset write aborted');
            }
            try {
              rowsWritten += countOf(await client.query(insertPrefix + tuple, timeoutMs));
            } catch (rowErr) {
              const reason = incompatibleRowReason(rowErr);
              if (reason === null) throw rowErr;
              onRowRejected(positions[i] ?? i, reason);
            }
          }
        }
        tuples = [];
        positions = [];
        bytes = 0;
        write.onBatch?.(rowsWritten);
      };

      let first = true;
      let rowNumber = 0;
      for await (const batch of batches) {
        if (!first) await yieldToEventLoop();
        if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
        first = false;
        for (const [position, row] of batch.entries()) {
          rowNumber += 1;
          if (upsert !== null) refuseNullKey(row, upsert.keys, rowNumber);
          const tuple = mysql.format(
            placeholders,
            columns.map((c: SinkColumn) => formatValue(row[c.mapped], c.mapped)),
          );
          if (tuples.length > 0 && bytes + tuple.length > INSERT_BYTE_BUDGET) await flush();
          tuples.push(tuple);
          positions.push(position);
          bytes += tuple.length;
        }
        await flush();
      }
      await flush();

      if (write.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset write aborted');
      const unverified = write.verifyBeforeCommit?.(rowsWritten) ?? null;
      if (unverified !== null) throw new DatasetIoError('permanent', unverified);
      try {
        await client.query('COMMIT', timeoutMs);
      } catch (err) {
        if (!commitOutcomeUnknown(err)) throw err;
        inTransaction = false;
        throw new DatasetIoError(
          'permanent',
          unknownCommitMessage(
            mysqlReadFailure(err, `the copy into '${spelled}' could not commit`, write.secret)
              .message,
            `rows may have landed in '${spelled}'`,
          ),
          { cause: err, partialWritePossible: true },
        );
      }
      inTransaction = false;
    } catch (err) {
      const failure = mysqlReadFailure(err, `the copy into '${spelled}' failed`, write.secret);
      let unwound = true;
      if (inTransaction) {
        try {
          await client.query('ROLLBACK', timeoutMs);
        } catch {
          unwound = false;
        }
      }
      if (unwound) throw failure;
      throw new DatasetIoError(
        classifySinkFailure({ kind: failure.kind, partialWritePossible: true }),
        `${failure.message} - and the rollback FAILED, so rows may have landed in '${spelled}'`,
        { cause: err, partialWritePossible: true },
      );
    }
    return { rowsWritten };
  } finally {
    try {
      // Ending a session with an open transaction rolls it back server-side.
      await client.end();
    } catch {
      // A close that fails must never replace the outcome being unwound.
    }
  }
}

/** A generated column refuses any value (error 3105), so naming one in the
 * mapping is refused before the first row, as postgres refuses its own. */
function refuseGeneratedColumns(
  resolved: readonly SinkColumn[],
  columns: DescribedSinkTable['columns'],
): void {
  const generated = new Set(columns.filter((c) => c.generated).map((c) => c.name));
  const said = resolved.filter((c) => generated.has(c.actual)).map((c) => `'${c.mapped}'`);
  if (said.length === 0) return;
  throw new DatasetIoError(
    'permanent',
    `${said.join(', ')} ${said.length === 1 ? 'is a generated column' : 'are generated columns'} — mysql refuses any value for it, so it cannot be a copy target`,
  );
}
