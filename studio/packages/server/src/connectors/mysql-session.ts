import mysql from 'mysql2';
import {
  DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
  DEFAULT_MYSQL_PORT,
  DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS,
  formatZodIssues,
  isSqlIdentifier,
  mysqlConnectionConfigSchema,
  type DatasetKind,
  type PostgresSslMode,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { redactSecrets } from './redact.js';
import type { ConnectorErrorKind } from './types.js';

/**
 * #1406 OR15 — reaching a MySQL (or MariaDB) server: the driver options, the
 * client seam, the session and the failure classes. The leaf below `mysql.ts`,
 * as `postgres-session.ts` is below `postgres.ts`, so the writer slice can
 * reach a server without importing the reader back.
 */

/** What `mysql2` is given for a connection, once this module has translated
 * the config. Every key is set: see `mysqlClientOptionsFor`. */
export interface MysqlClientOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** `false` = plaintext. The default factory omits the key for `false`,
   * which is how `mysql2` spells "no TLS". */
  ssl: false | { rejectUnauthorized: boolean };
  connectTimeout: number;
}

/** A statement's rows and its column names, in the server's order. A
 * statement that returns no rows (an INSERT, a DELETE) has none of either,
 * and the server's count of the rows it changed instead (S4c's writer). */
export interface MysqlQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly fields: readonly string[];
  readonly affectedRows?: number;
  /** The server's info text for the statement, where it sent one: for a
   * multi-row INSERT, `Records: N  Duplicates: D  Warnings: W`. */
  readonly info?: string;
}

/** A value bound to a `?` placeholder. */
export type MysqlBindValue = string | number | null;

/**
 * The surface this module needs from an open connection, so a read can be
 * asserted without a live server.
 *
 * `query` buffers its result and is for statements that return little: the
 * session set-up, the describe, the catalog reads. `timeoutMs` is `mysql2`'s
 * client timer on the statement. With `values` it runs as a server-side
 * prepared statement, so a value never enters the statement text.
 *
 * `stream` is the data read: rows arrive as the server sends them, and the
 * socket is paused while the consumer is not pulling, so a large table is
 * never held whole in memory.
 *
 * `end` closes politely, after any statement still running; `destroy` drops
 * the socket now. A reader that stops before its stream ends must destroy,
 * because ending would first receive every row it no longer wants.
 */
export interface MysqlClient {
  query(
    sql: string,
    timeoutMs: number,
    values?: readonly MysqlBindValue[],
  ): Promise<MysqlQueryResult>;
  stream(sql: string): AsyncIterable<Record<string, unknown>>;
  end(): Promise<unknown>;
  destroy(): void;
}

/** Opens a connection; it is connected when the promise resolves. */
export type MysqlClientFactory = (options: MysqlClientOptions) => Promise<MysqlClient>;

/**
 * Re-read a `DATE`, `DATETIME` or `TIMESTAMP` as UTC, or hand back MySQL's text.
 *
 * `mysql2` would build a `Date` in the studio process's own zone, so the same
 * row would copy different text depending on where studio runs: the reason
 * `parseNaiveTimestampAsUtc` exists for postgres. Every session is pinned to
 * `time_zone = '+00:00'` (see `openMysqlSession`), so a `TIMESTAMP`, which
 * MySQL stores as an instant, also arrives as UTC text, and reading every one
 * of the three as UTC is right.
 *
 * A value with no `Date` stays text: MySQL's zero date (`0000-00-00`), a zero
 * month or day, or a day the month does not have (stored under
 * `ALLOW_INVALID_DATES`). Inventing a date for them would be the
 * reinterpretation §6.2 forbids; as text, a string target copies them and a
 * date target refuses them.
 */
const MYSQL_CIVIL_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?)?$/;

export function mysqlCivilValue(text: string): Date | string {
  const m = MYSQL_CIVIL_DATETIME_RE.exec(text);
  if (m === null) return text;
  const [, y, mo, d, hh, mi, ss, frac] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1) return text;
  const date = new Date(
    Date.UTC(
      year,
      month - 1,
      day,
      Number(hh ?? '0'),
      Number(mi ?? '0'),
      Number(ss ?? '0'),
      // Truncated, never rounded, so a value does not move past its own second.
      frac === undefined ? 0 : Number(frac.padEnd(6, '0').slice(0, 3)),
    ),
  );
  // `Date.UTC` maps years 0-99 onto 1900-1999.
  if (year <= 99) date.setUTCFullYear(year);
  // A day the month does not have rolls over; that is not this value.
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return text;
  return date;
}

const CIVIL_TYPES: ReadonlySet<string> = new Set([
  'DATE',
  'NEWDATE',
  'DATETIME',
  'DATETIME2',
  'TIMESTAMP',
  'TIMESTAMP2',
]);

export const defaultMysqlClientFactory: MysqlClientFactory = async (options) => {
  const { ssl, ...rest } = options;
  const connection = mysql.createConnection({
    ...rest,
    ...(ssl === false ? {} : { ssl }),
    // One statement per call. `mysql2`'s default already, spelled so a
    // driver default changing cannot open a stacked-statement path.
    multipleStatements: false,
    // A BIGINT or DECIMAL past 2^53 arrives as its exact text, not a rounded
    // number. Within it, a BIGINT is a number.
    supportBigNumbers: true,
    bigNumberStrings: false,
    // Any `Date` the driver builds itself is UTC (the binary protocol of a
    // prepared statement), matching the text protocol's dates below.
    timezone: 'Z',
    typeCast(field, next) {
      if (!CIVIL_TYPES.has(field.type)) return next();
      const text = field.string();
      return text === null ? null : mysqlCivilValue(text);
    },
  });
  await new Promise<void>((resolve, reject) => {
    connection.connect((err) => (err ? reject(err) : resolve()));
  });
  // A failure after connecting (the server going away between statements) is
  // reported by the statement it fails; the listener keeps it from being an
  // unhandled `error` event on the connection itself.
  connection.on('error', () => {});
  return {
    query: (sql, timeoutMs, values) =>
      new Promise<MysqlQueryResult>((resolve, reject) => {
        const done = (err: unknown, rows: unknown, fields: unknown) => {
          if (err) {
            reject(err);
            return;
          }
          const header = Array.isArray(rows)
            ? null
            : (rows as { affectedRows?: unknown; info?: unknown } | null);
          const affected = header?.affectedRows;
          const info = header?.info;
          resolve({
            rows: Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [],
            fields: Array.isArray(fields) ? fields.map((f: { name: string }) => f.name) : [],
            ...(typeof affected === 'number' ? { affectedRows: affected } : {}),
            ...(typeof info === 'string' && info !== '' ? { info } : {}),
          });
        };
        if (values === undefined || values.length === 0) {
          connection.query({ sql, timeout: timeoutMs }, done);
        } else {
          connection.execute({ sql, timeout: timeoutMs }, [...values], done);
        }
      }),
    stream: (sql) =>
      connection.query({ sql }).stream() as unknown as AsyncIterable<Record<string, unknown>>,
    end: () =>
      new Promise<void>((resolve, reject) => {
        connection.end((err) => (err ? reject(err) : resolve()));
      }),
    destroy: () => connection.destroy(),
  };
};

/** `sslmode` to `mysql2`'s `ssl`, by hand, with `postgres`'s meanings:
 * `require` encrypts without checking who answers, `verify-full` checks the
 * certificate and the host name. */
export function mysqlSslOptionFor(
  sslmode: PostgresSslMode,
): false | { rejectUnauthorized: boolean } {
  switch (sslmode) {
    case 'disable':
      return false;
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-full':
      return { rejectUnauthorized: true };
  }
}

/** Build the `mysql2` options for a parsed config and password. Every default
 * is spelled here rather than left to the driver, so what a connection reaches
 * is what its config says and nothing else. */
export function mysqlClientOptionsFor(
  config: {
    host: string;
    port?: number;
    database: string;
    user: string;
    sslmode: PostgresSslMode;
    connectTimeoutMs?: number;
  },
  password: string,
): MysqlClientOptions {
  return {
    host: config.host,
    port: config.port ?? DEFAULT_MYSQL_PORT,
    database: config.database,
    user: config.user,
    password,
    ssl: mysqlSslOptionFor(config.sslmode),
    connectTimeout: config.connectTimeoutMs ?? DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
  };
}

export function mysqlStatementTimeoutMsOf(config: { statementTimeoutMs?: number }): number {
  return config.statementTimeoutMs ?? DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS;
}

/**
 * Driver codes that make a READ worth retrying. Fail-safe, as postgres's list
 * is: only a named code is `transient`, and anything else is `permanent`.
 */
const TRANSIENT_MYSQL_CODES: ReadonlySet<string> = new Set([
  'PROTOCOL_CONNECTION_LOST', // the server closed the connection
  'PROTOCOL_SEQUENCE_TIMEOUT', // our own client timer on a statement
  'ER_QUERY_TIMEOUT', // the server's max_execution_time
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR', // too many connections
  'ER_SERVER_SHUTDOWN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export function isTransientMysqlCode(code: string): boolean {
  return TRANSIENT_MYSQL_CODES.has(code);
}

/** A driver failure as a `DatasetIoError`, its message scrubbed of the secret. */
export function mysqlReadFailure(
  err: unknown,
  context: string,
  secret: string | null,
): DatasetIoError {
  if (err instanceof DatasetIoError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const kind: ConnectorErrorKind =
    typeof code === 'string' && isTransientMysqlCode(code) ? 'transient' : 'permanent';
  const raw = err instanceof Error ? err.message : String(err);
  return new DatasetIoError(kind, `${context}: ${redactSecrets(raw, [secret])}`, { cause: err });
}

/** The dataset kinds a mysql connection can hold. */
export const MYSQL_DATASET_KINDS: readonly DatasetKind[] = ['table', 'query'];

export function notAMysqlKind(kind: DatasetKind): string {
  return `a mysql connection holds ${MYSQL_DATASET_KINDS.join(' and ')} datasets, not '${kind}'`;
}

/**
 * One connected session, pinned to UTC. Every entry point opens one and closes
 * it in a `finally`; nothing pools.
 */
export async function openMysqlSession(
  createClient: MysqlClientFactory,
  connectionConfig: Record<string, unknown>,
  secret: string | null,
  context: string,
): Promise<MysqlClient> {
  const cfg = mysqlConnectionConfigSchema.safeParse(connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid mysql connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  if (secret === null || secret === '') {
    throw new DatasetIoError(
      'permanent',
      'this mysql connection has no secret — mysql needs a password, bound as the connection secret',
    );
  }
  let client: MysqlClient;
  try {
    client = await createClient(mysqlClientOptionsFor(cfg.data, secret));
  } catch (err) {
    throw mysqlReadFailure(err, context, secret);
  }
  try {
    // `mysqlCivilValue` reads every date as UTC; this makes that true of a
    // TIMESTAMP, which MySQL renders in the session's zone.
    await client.query("SET time_zone = '+00:00'", mysqlStatementTimeoutMsOf(cfg.data));
    return client;
  } catch (err) {
    client.destroy();
    throw mysqlReadFailure(err, context, secret);
  }
}

/** A MySQL identifier in backticks, after refusing anything that is not a bare
 * identifier (`quoteIdentifier`'s policy, with MySQL's quote character). */
export function quoteMysqlIdentifier(value: string, label: string): string {
  if (!isSqlIdentifier(value)) {
    throw new DatasetIoError(
      'permanent',
      `${label} '${value}' is not a bare SQL identifier, so it cannot be quoted into a statement`,
    );
  }
  return `\`${value.replace(/`/g, '``')}\``;
}

/** `` `schema`.`table` ``, or a bare table in the connection's own database.
 * In MySQL a schema is a database. */
export function qualifiedMysqlTable(cfg: { schema?: string; table: string }): string {
  return cfg.schema === undefined
    ? quoteMysqlIdentifier(cfg.table, 'table')
    : `${quoteMysqlIdentifier(cfg.schema, 'schema')}.${quoteMysqlIdentifier(cfg.table, 'table')}`;
}
