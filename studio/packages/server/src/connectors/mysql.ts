import {
  COPY_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  datasetConfigSchema,
  formatZodIssues,
  mysqlConnectionConfigSchema,
  queryDatasetConfigSchema,
  tableDatasetConfigSchema,
  DEFAULT_MYSQL_PORT,
  type DatasetAddress,
  type DatasetKind,
} from '@autonomy-studio/shared';
import type { ActivityContext, ActivityEvent, ConnectorAdapter, ResolvedDataset } from './types.js';
import { failed } from './activity-events.js';
import { COPY_BATCH_ROWS } from '../limits.js';
import { DatasetIoError } from './dataset-io-error.js';
import { runCopyActivity } from './copy.js';
import { runLookupActivity } from './lookup.js';
import { refuseForeignSink, writeRowsToSink } from './copy-sink.js';
import { yieldToEventLoop } from './scheduling.js';
import { queryTimeoutSecondsOf, startQueryClock } from './query-timeout.js';
import { runTableMetadata } from './table-metadata.js';
import type { SourceIo } from './source-io.js';
import { mysqlTableMetadata } from './mysql-table-metadata.js';
import {
  defaultMysqlClientFactory,
  MYSQL_DATASET_KINDS,
  mysqlClientOptionsFor,
  mysqlReadFailure,
  mysqlStatementTimeoutMsOf,
  notAMysqlKind,
  openMysqlSession,
  qualifiedMysqlTable,
  type MysqlClient,
  type MysqlClientFactory,
} from './mysql-session.js';
export {
  defaultMysqlClientFactory,
  isTransientMysqlCode,
  mysqlCivilValue,
  mysqlClientOptionsFor,
  mysqlSslOptionFor,
  type MysqlClient,
  type MysqlClientFactory,
  type MysqlClientOptions,
  type MysqlQueryResult,
} from './mysql-session.js';

/**
 * #1406 OR15 — the `mysql` STORE connector (MySQL and MariaDB).
 *
 * S4a built the connection half: the kind, its config, its credential and a
 * probe. S4b (this) adds the READER: `table` and `query` datasets on a mysql
 * connection are a Copy source, Lookup reads them (and so Preview does), and
 * Get metadata reads a table. The writer and Script are later slices, so a
 * mysql connection is no Copy sink yet (`refuseForeignSink`, from the
 * catalog's `sinkConnectionKinds`) and Script is refused below.
 *
 * Not yet, each refused with a sentence rather than half-done: a `query`
 * dataset's named parameters, Dynamic range (no `planPartitions`) and
 * Incremental load (no `planIncremental`).
 */

/**
 * A driver error in the operator's words. The named codes return fixed
 * sentences; anything else passes the driver's message on with the secret
 * scrubbed out, because that message is a dependency's text this module does
 * not control.
 */
function probeFailureSentence(err: unknown, secret: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  const raw = err instanceof Error ? err.message : String(err);
  const message = secret === '' ? raw : raw.split(secret).join('[redacted]');
  switch (code) {
    case 'ER_ACCESS_DENIED_ERROR':
      return 'the server refused that user or password';
    case 'ER_DBACCESS_DENIED_ERROR':
      return 'that user may not use that database';
    case 'ER_BAD_DB_ERROR':
      return 'the server has no database of that name';
    case 'ECONNREFUSED':
      return 'nothing is listening at that host and port';
    case 'ENOTFOUND':
      return 'that host name does not resolve';
    case 'ETIMEDOUT':
      return 'the host did not answer before the connect timeout';
    case 'HANDSHAKE_NO_SSL_SUPPORT':
      return 'the server does not offer TLS; set TLS mode to Disable only if plaintext is acceptable';
    case 'PROTOCOL_SEQUENCE_TIMEOUT':
      return 'the server did not answer select 1 before the statement timeout';
    default:
      return message;
  }
}

/** Build the adapter over an injectable client factory. The default opens a
 * real `mysql2` connection; tests pass a recorder through the same seam. */
export function createMysqlAdapter(
  createClient: MysqlClientFactory = defaultMysqlClientFactory,
): ConnectorAdapter {
  return {
    kind: 'mysql',
    configSchema: mysqlConnectionConfigSchema,

    async testConnection(config, secret) {
      const cfg = mysqlConnectionConfigSchema.safeParse(config);
      if (!cfg.success) {
        return {
          ok: false,
          error: `invalid mysql connection config: ${formatZodIssues(cfg.error.issues)}`,
        };
      }
      // An empty password is as much a miss as a null one: the operator has
      // not bound a credential, so there is nothing to test.
      if (secret === null || secret === '') {
        return {
          ok: false,
          error:
            'this mysql connection has no secret — mysql needs a password, bound as the connection secret',
        };
      }

      // Typed to resolve, never reject: a caller gets a sentence.
      let client: MysqlClient | undefined;
      try {
        client = await createClient(mysqlClientOptionsFor(cfg.data, secret));
        // A statement, not just an open: it proves the credential reached a
        // working session.
        await client.query('select 1', mysqlStatementTimeoutMsOf(cfg.data));
        return { ok: true, probed: 'liveness' };
      } catch (err) {
        return { ok: false, error: probeFailureSentence(err, secret) };
      } finally {
        try {
          await client?.end();
        } catch {
          // Nothing to report — the probe already has its answer.
        }
      }
    },

    resolveDatasetAddress: (a) => resolveMysqlDatasetAddress({ ...a, createClient }),

    async *runActivity(
      ctx: ActivityContext,
      secret: string | null,
      _secretFields?: Readonly<Record<string, string>>,
      // The SINK's credential, distinct from `secret` (the source's): a copy
      // from mysql into postgres resolves two.
      sinkSecret?: string | null,
    ): AsyncIterable<ActivityEvent> {
      const read = (
        dataset: ResolvedDataset,
        signal: AbortSignal | undefined,
        batchRows?: number,
      ): MysqlDatasetRead => ({
        connectionConfig: ctx.connectionConfig,
        secret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        createClient,
        ...(signal === undefined ? {} : { signal }),
        ...(batchRows === undefined ? {} : { batchRows }),
      });
      // The read half, shared by Copy and Lookup as postgres's is. A table or
      // query declares no `nullValue`/`dateFormat`, so `{}` is true.
      const source: SourceIo = {
        sourceCoercion: () => ({}),
        readBatches: ({ dataset, signal, batchRows }) =>
          readMysqlDatasetBatches(read(dataset, signal, batchRows)),
      };

      if (ctx.activityType === COPY_ACTIVITY_TYPE) {
        yield* runCopyActivity(ctx, {
          ...source,
          refuseSink: refuseForeignSink,
          describeSource: ({ dataset, signal }) =>
            describeMysqlDatasetColumns(read(dataset, signal)),
          // Dispatched by the SINK's kind, and validated against its own
          // schema there: a mysql source writes into sqlite, postgres or a file.
          writeRows: ({ batches, ...request }) =>
            writeRowsToSink({ ...request, sinkSecret: sinkSecret ?? null }, batches),
        });
        return;
      }

      if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
        yield* runLookupActivity(ctx, source);
        return;
      }

      if (ctx.activityType === GET_METADATA_ACTIVITY_TYPE) {
        yield* runTableMetadata(
          ctx,
          mysqlTableMetadata({ createClient, connectionConfig: ctx.connectionConfig, secret }),
        );
        return;
      }

      // Script (a later slice) and every activity a store does not run.
      yield failed(
        'permanent',
        `a mysql connection is a STORE binding and runs no activity of its own (got '${ctx.activityType}')`,
      );
    },
  };
}

/** One source read, in `PostgresDatasetRead`'s shape. The connection config
 * is unparsed: it is re-validated when the session opens. */
export interface MysqlDatasetRead {
  readonly connectionConfig: Record<string, unknown>;
  readonly secret: string | null;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  readonly createClient: MysqlClientFactory;
  readonly batchRows?: number;
  readonly signal?: AbortSignal;
}

/** The alias the describe wrap gives the operator's statement. MySQL requires
 * a derived table to have one. */
const SOURCE_ALIAS = '`__studio_src`';

/**
 * The SELECT a source dataset resolves to, with every refusal owed before a
 * session opens.
 *
 * - A trailing `;` is refused, not stripped, as on postgres: the describe wrap
 *   would turn it into a syntax error, and the SQL that runs must be the SQL
 *   saved.
 * - Declared named parameters are refused for now. MySQL binds `?`, and turning
 *   `:name` into `?` safely needs a lexer for MySQL's own quoting and comments
 *   (backslash escapes, backticks, `#` comments), as postgres's rewrite has for
 *   its. Refusing says so; ignoring them would run a different query.
 */
function sourceStatementFor(
  datasetKind: DatasetKind,
  datasetConfig: Record<string, unknown>,
): string {
  if (!MYSQL_DATASET_KINDS.includes(datasetKind)) {
    throw new DatasetIoError('permanent', notAMysqlKind(datasetKind));
  }
  const parsed = datasetConfigSchema(datasetKind).safeParse(datasetConfig);
  if (!parsed.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid ${datasetKind} dataset config: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  if (datasetKind === 'table') {
    return `SELECT * FROM ${qualifiedMysqlTable(tableDatasetConfigSchema.parse(parsed.data))}`;
  }
  const cfg = queryDatasetConfigSchema.parse(parsed.data);
  if (cfg.sql.trimEnd().endsWith(';')) {
    throw new DatasetIoError(
      'permanent',
      'this query dataset ends in a semicolon; mysql reads one statement at a time, so remove the trailing `;`',
    );
  }
  if (cfg.parameters !== undefined && Object.keys(cfg.parameters).length > 0) {
    throw new DatasetIoError(
      'permanent',
      'a query on a mysql connection cannot bind named parameters yet; remove the parameters from this dataset',
    );
  }
  return cfg.sql;
}

/**
 * The source's actual columns, before the first row moves (§7's drift gate).
 * `LIMIT 0` on the statement wrapped as a derived table: the column list and
 * no rows. The wrap is also a one-statement gate, on top of the driver's
 * `multipleStatements: false`. Names come back uncollapsed, as postgres's do.
 */
export async function describeMysqlDatasetColumns(read: MysqlDatasetRead): Promise<string[]> {
  const sql = sourceStatementFor(read.datasetKind, read.datasetConfig);
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset describe aborted');
  const conn = mysqlConnectionConfigSchema.safeParse(read.connectionConfig);
  const timeoutMs = mysqlStatementTimeoutMsOf(conn.success ? conn.data : {});
  const client = await openMysqlSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the mysql server to describe the source',
  );
  try {
    const result = await client.query(
      `SELECT * FROM (${sql}) AS ${SOURCE_ALIAS} LIMIT 0`,
      timeoutMs,
    );
    return [...result.fields];
  } catch (err) {
    throw mysqlReadFailure(err, 'the source statement could not be described', read.secret);
  } finally {
    try {
      await client.end();
    } catch {
      // A close that fails must never replace the outcome being unwound.
    }
  }
}

/**
 * The source, streamed in batches.
 *
 * MySQL has no `DECLARE CURSOR` outside a stored program, so the read is the
 * driver's row stream: the server sends the result as one statement and the
 * socket is paused whenever the reader is not pulling, so memory holds one
 * batch. It runs inside `START TRANSACTION READ ONLY`, which refuses a write
 * the statement might attempt and gives every row one snapshot (InnoDB).
 *
 * THE STATEMENT TIMEOUT BOUNDS A BATCH, as it bounds one FETCH on postgres: a
 * batch that takes longer than `statementTimeoutMs` to arrive stops the read
 * (transient). A query dataset's `queryTimeoutSeconds` bounds the whole read.
 *
 * ENDING: a read that ran to its end is rolled back and closed politely. One
 * that stopped early (Lookup has its rows, a failure, a cancel) destroys the
 * socket, because a polite close would first receive every remaining row.
 */
export async function* readMysqlDatasetBatches(
  read: MysqlDatasetRead,
): AsyncIterable<readonly Record<string, unknown>[]> {
  const sql = sourceStatementFor(read.datasetKind, read.datasetConfig);
  const batchRows = read.batchRows ?? COPY_BATCH_ROWS;
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
  const conn = mysqlConnectionConfigSchema.safeParse(read.connectionConfig);
  const statementTimeoutMs = mysqlStatementTimeoutMsOf(conn.success ? conn.data : {});

  const client = await openMysqlSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the mysql server to read the source',
  );
  // Started after connecting, so the connect does not count against it.
  const clock = startQueryClock(queryTimeoutSecondsOf(read.datasetKind, read.datasetConfig));
  let rows: AsyncIterator<Record<string, unknown>> | undefined;
  let finished = false;
  try {
    try {
      await client.query('START TRANSACTION READ ONLY', statementTimeoutMs);
    } catch (err) {
      throw mysqlReadFailure(
        err,
        'the source statement could not be opened for reading',
        read.secret,
      );
    }
    rows = client.stream(sql)[Symbol.asyncIterator]();

    let first = true;
    for (;;) {
      if (!first) await yieldToEventLoop();
      first = false;
      if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
      const left = clock.remainingMs();
      const byQueryTimeout = left !== null && left < statementTimeoutMs;
      const batch = await nextBatch(
        rows,
        batchRows,
        byQueryTimeout ? left : statementTimeoutMs,
        () =>
          byQueryTimeout
            ? clock.expired()
            : new DatasetIoError(
                'transient',
                `the source could not be read: no batch of rows arrived within the statement timeout of ${String(statementTimeoutMs)} ms`,
              ),
      ).catch((err: unknown) => {
        throw mysqlReadFailure(err, 'the source could not be read', read.secret);
      });
      if (batch.rows.length > 0) yield batch.rows;
      if (batch.done) break;
    }
    finished = true;
  } finally {
    if (finished) {
      try {
        await client.query('ROLLBACK', statementTimeoutMs);
      } catch {
        // The session is being closed regardless.
      }
      try {
        await client.end();
      } catch {
        // A close that fails must never replace the outcome being unwound.
      }
    } else {
      // Stop the stream first, so its end is not reported as an error nobody
      // listens for, then drop the socket.
      try {
        await rows?.return?.();
      } catch {
        // Already failed; the socket goes next.
      }
      client.destroy();
    }
  }
}

/** Up to `size` rows from `rows`, or fewer if it ends; `timeout()` is thrown if
 * the batch is not complete within `withinMs`. */
async function nextBatch(
  rows: AsyncIterator<Record<string, unknown>>,
  size: number,
  withinMs: number,
  timeout: () => Error,
): Promise<{ rows: Record<string, unknown>[]; done: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeout()), Math.max(0, Math.ceil(withinMs)));
  });
  // A rejection that lands after the batch completed is nobody's.
  expired.catch(() => {});
  try {
    const batch: Record<string, unknown>[] = [];
    while (batch.length < size) {
      const next = await Promise.race([rows.next(), expired]);
      if (next.done === true) return { rows: batch, done: true };
      batch.push(next.value);
    }
    return { rows: batch, done: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * WHERE a mysql dataset physically is (§2.1), for the self-copy gate.
 *
 * `store` is `host:port/database`, the non-secret spelling. `storeIdentity` is
 * the server's `@@server_uuid`, which two spellings of one host share; MariaDB
 * has no such variable, and then it is null and the gate compares `store`.
 * `object` is the table as MySQL's catalog spells it, `schema.table`, with the
 * schema filled in from the connection's database, so it names the table
 * whichever database the connection opens in. A query keeps `object: null`.
 *
 * Only the CONNECT may refuse; either catalog read failing leaves its half
 * null (postgres's reasoning: a null never causes a refusal).
 */
export async function resolveMysqlDatasetAddress(args: {
  readonly connectionConfig: Record<string, unknown>;
  readonly dataset: ResolvedDataset;
  readonly secret: string | null;
  readonly createClient: MysqlClientFactory;
}): Promise<DatasetAddress> {
  const cfg = mysqlConnectionConfigSchema.safeParse(args.connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid mysql connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  if (!MYSQL_DATASET_KINDS.includes(args.dataset.kind)) {
    throw new DatasetIoError('permanent', notAMysqlKind(args.dataset.kind));
  }
  const store = `${cfg.data.host}:${String(cfg.data.port ?? DEFAULT_MYSQL_PORT)}/${cfg.data.database}`;

  let target: { schema?: string; table: string } | null = null;
  if (args.dataset.kind === 'table') {
    const parsed = datasetConfigSchema('table').safeParse(args.dataset.config);
    if (!parsed.success) {
      throw new DatasetIoError(
        'permanent',
        `invalid table dataset config: ${formatZodIssues(parsed.error.issues)}`,
      );
    }
    target = tableDatasetConfigSchema.parse(parsed.data);
    // Refuses a name that is not an identifier, as the reader would.
    qualifiedMysqlTable(target);
  }

  const timeoutMs = mysqlStatementTimeoutMsOf(cfg.data);
  const client = await openMysqlSession(
    args.createClient,
    args.connectionConfig,
    args.secret,
    'cannot reach the mysql server to resolve the dataset address',
  );
  let storeIdentity: string | null = null;
  let object: string | null = null;
  try {
    try {
      const result = await client.query('SELECT @@server_uuid AS id', timeoutMs);
      const id = result.rows[0]?.['id'];
      storeIdentity = typeof id === 'string' && id !== '' ? id : null;
    } catch {
      // Unidentifiable: the gate falls back to the `store` string.
    }
    if (target !== null) {
      try {
        const result = await client.query(
          'SELECT table_schema AS s, table_name AS t FROM information_schema.tables ' +
            'WHERE table_schema = COALESCE(?, DATABASE()) AND table_name = ?',
          timeoutMs,
          [target.schema ?? null, target.table],
        );
        const row = result.rows[0];
        if (typeof row?.['s'] === 'string' && typeof row['t'] === 'string') {
          object = `${row['s']}.${row['t']}`;
        }
      } catch {
        // Unresolvable: a null object never matches.
      }
    }
  } finally {
    try {
      await client.end();
    } catch {
      // The address is already answered.
    }
  }
  return { kind: 'mysql', store, storeIdentity, object };
}

export const mysqlAdapter: ConnectorAdapter = createMysqlAdapter();
