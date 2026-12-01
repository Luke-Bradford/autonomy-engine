import mysql from 'mysql2/promise';
import {
  DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
  DEFAULT_MYSQL_PORT,
  DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS,
  formatZodIssues,
  mysqlConnectionConfigSchema,
  type PostgresSslMode,
} from '@autonomy-studio/shared';
import type { ActivityContext, ActivityEvent, ConnectorAdapter } from './types.js';
import { failed } from './activity-events.js';

/**
 * #1406 OR15 S4a — the `mysql` STORE connector (MySQL and MariaDB).
 *
 * THIS SLICE IS THE CONNECTION HALF AND MOVES NO DATA, the way the first
 * postgres slice was: the kind, its config, its credential and a probe that
 * tells the truth about all three. No dataset kind binds a mysql connection
 * and no activity lists it, so the executor refuses a mysql node before it
 * reaches `runActivity`; the refusal there is for a caller that bypasses the
 * catalog. The reader, the writer and Script follow in later slices.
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

/** The surface this module needs from an open connection, so the probe can be
 * asserted without a live server. `timeoutMs` is `mysql2`'s per-query client
 * timer, the one cap that holds whatever the server does. */
export interface MysqlClient {
  query(sql: string, timeoutMs: number): Promise<unknown>;
  end(): Promise<unknown>;
}

/** Opens a connection. Async because `mysql2/promise` connects in
 * `createConnection` itself. */
export type MysqlClientFactory = (options: MysqlClientOptions) => Promise<MysqlClient>;

export const defaultMysqlClientFactory: MysqlClientFactory = async (options) => {
  const { ssl, ...rest } = options;
  const connection = await mysql.createConnection({
    ...rest,
    ...(ssl === false ? {} : { ssl }),
    // One statement per call. `mysql2`'s default already, spelled so a
    // driver default changing cannot open a stacked-statement path.
    multipleStatements: false,
  });
  return {
    query: (sql, timeoutMs) => connection.query({ sql, timeout: timeoutMs }),
    end: () => connection.end(),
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
        await client.query(
          'select 1',
          cfg.data.statementTimeoutMs ?? DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS,
        );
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

    async *runActivity(ctx: ActivityContext): AsyncIterable<ActivityEvent> {
      yield failed(
        'permanent',
        `a mysql connection is a STORE binding and runs no activity of its own (got '${ctx.activityType}')`,
      );
    },
  };
}

export const mysqlAdapter: ConnectorAdapter = createMysqlAdapter();
