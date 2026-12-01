import { createHash } from 'node:crypto';
import type { AddressInfo, Server as NetServer } from 'node:net';
import mysql from 'mysql2';

/**
 * #1406 OR15 S4a — a small MySQL server for tests, built on `mysql2`'s own
 * server half: one user, one database, `mysql_native_password` sign-in that
 * CHECKS the password (a wrong one is refused with 1045, as MySQL refuses it),
 * and `select 1`. It offers no TLS, so a client that asks for TLS is refused
 * the way a server without it refuses one.
 *
 * S4b — and the statements the reader and Get metadata send, over tables a
 * test plants (`put`): the session set-up and the read-only transaction
 * (answered OK), `SELECT * FROM` a table (its rows, in the text protocol as
 * MySQL sends them), the describe wrap around that (its columns, no rows),
 * `SHOW COLUMNS FROM`, `COUNT(*)` and the `EXISTS` probe. Anything else is
 * refused as a parse error, so a reader that sends something new fails loudly
 * here; that includes a prepared statement.
 */

export const FAKE_MYSQL_USER = 'studio';
export const FAKE_MYSQL_PASSWORD = 'fake-mysql-password';
export const FAKE_MYSQL_DATABASE = 'bench';

/** MySQL's error numbers for the refusals the fake makes. */
const ER_ACCESS_DENIED_ERROR = 1045;
const ER_BAD_DB_ERROR = 1049;
const ER_PARSE_ERROR = 1064;
const ER_NO_SUCH_TABLE = 1146;

/** `CLIENT_*` capability bits the fake offers: protocol 4.1 with plugin
 * sign-in and a database in the handshake. Not `CLIENT_SSL` (0x800). */
const CAPABILITIES =
  0x1 | // LONG_PASSWORD
  0x4 | // LONG_FLAG
  0x8 | // CONNECT_WITH_DB
  0x200 | // PROTOCOL_41
  0x2000 | // TRANSACTIONS
  0x8000 | // SECURE_CONNECTION
  0x80000; // PLUGIN_AUTH

/** `MYSQL_TYPE_LONGLONG`, and `binary`, for the one column `select 1` returns. */
const COLUMN_TYPE_LONGLONG = 8;
const CHARSET_BINARY = 63;
const CHARSET_UTF8MB4 = 45;

/** The column types a planted table can hold: each one's `MYSQL_TYPE_*`
 * number on the wire and its `column_type` in `SHOW COLUMNS`. */
const COLUMN_TYPES = {
  LONGLONG: { code: COLUMN_TYPE_LONGLONG, sql: 'bigint' },
  DOUBLE: { code: 5, sql: 'double' },
  DATE: { code: 10, sql: 'date' },
  DATETIME: { code: 12, sql: 'datetime' },
  VAR_STRING: { code: 253, sql: 'varchar(255)' },
} as const;
type FakeColumnType = keyof typeof COLUMN_TYPES;

/** A table the fake serves: its columns and its rows, each value as MySQL's
 * text protocol carries it (a string) or SQL NULL. */
export interface FakeMysqlTable {
  readonly columns: readonly { name: string; type: FakeColumnType }[];
  readonly rows: readonly (readonly (string | null)[])[];
}

/** The statements the fake answers with OK and nothing else. */
const OK_STATEMENTS = [
  /^SET time_zone = '\+00:00'$/,
  /^START TRANSACTION READ ONLY$/,
  /^ROLLBACK$/,
];
/** `SELECT * FROM `t``, and the describe wrap around it. */
const SELECT_TABLE = /^SELECT \* FROM `(\w+)`$/;
const DESCRIBE_TABLE = /^SELECT \* FROM \(SELECT \* FROM `(\w+)`\) AS `__studio_src` LIMIT 0$/;
/** Get metadata's three reads. */
const SHOW_COLUMNS = /^SHOW COLUMNS FROM `(\w+)`$/;
const COUNT_ROWS = /^SELECT COUNT\(\*\) AS n FROM `(\w+)`$/;
const ANY_ROW = /^SELECT EXISTS \(SELECT 1 FROM `(\w+)`\) AS found$/;

export interface FakeMysql {
  readonly host: string;
  readonly port: number;
  /** Every statement a client sent, in order. */
  readonly queries: readonly string[];
  /** Plant (or replace) a table in the fake's one database. */
  put(name: string, table: FakeMysqlTable): void;
  close(): Promise<void>;
}

/** The part of `mysql2`'s server-side connection the fake drives. Its
 * published typings do not describe the server half. */
interface ServerConnection {
  /** The packet counter. MySQL restarts it at 0 for each client command;
   * `mysql2`'s server half does not, so the fake resets it itself. */
  sequenceId: number;
  serverHandshake(args: Record<string, unknown>): void;
  on(event: 'query' | 'stmt_prepare', listener: (sql: string) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  writeColumns(columns: readonly Record<string, unknown>[]): void;
  writeTextRow(values: readonly unknown[]): void;
  writeEof(): void;
  writeOk(): void;
  writeError(error: { message: string; code: number }): void;
}

interface AuthParams {
  readonly user: string;
  readonly database: string;
  readonly authPluginData1: Buffer;
  readonly authPluginData2: Buffer;
  readonly authToken: Buffer;
}

const sha1 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('sha1');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/** Whether `token` is `mysql_native_password`'s proof of `password` for this
 * handshake's scramble: SHA1(password) XOR SHA1(scramble + SHA1(SHA1(password))). */
function provesPassword(params: AuthParams, password: string): boolean {
  const stage1 = sha1(Buffer.from(password, 'utf8'));
  const scramble = Buffer.concat([
    params.authPluginData1.subarray(0, 8),
    params.authPluginData2.subarray(0, 12),
  ]);
  const mask = sha1(scramble, sha1(stage1));
  const expected = Buffer.from(stage1.map((byte, i) => byte ^ (mask[i] ?? 0)));
  return params.authToken.length === expected.length && params.authToken.equals(expected);
}

function columnDefinition(column: FakeMysqlTable['columns'][number]) {
  const text = column.type === 'VAR_STRING';
  return {
    catalog: 'def',
    schema: FAKE_MYSQL_DATABASE,
    table: '',
    orgTable: '',
    name: column.name,
    orgName: column.name,
    characterSet: text ? CHARSET_UTF8MB4 : CHARSET_BINARY,
    columnLength: 255,
    columnType: COLUMN_TYPES[column.type].code,
    // BINARY_FLAG on a number, as MySQL sets it.
    flags: text ? 0 : 0x80,
    decimals: column.type === 'DOUBLE' ? 31 : 0,
  };
}

/** `SHOW COLUMNS`' six columns, MySQL's names, one row per column. */
const SHOW_COLUMNS_RESULT = ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'].map((name) => ({
  name,
  type: 'VAR_STRING' as const,
}));

export async function startFakeMysql(
  planted: Readonly<Record<string, FakeMysqlTable>> = {},
): Promise<FakeMysql> {
  const tables = new Map<string, FakeMysqlTable>(Object.entries(planted));
  const queries: string[] = [];
  let connectionId = 0;

  const server = mysql.createServer((raw) => {
    const conn = raw as unknown as ServerConnection;
    conn.on('error', () => {
      // A client that hangs up mid-handshake is not the fake's failure.
    });
    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.0-studio-fake',
      connectionId: ++connectionId,
      statusFlags: 2,
      // utf8mb4, as MySQL 8 defaults to: the fake writes every text value in
      // this encoding, and 3-byte `utf8` (33) cannot carry an emoji.
      characterSet: CHARSET_UTF8MB4,
      capabilityFlags: CAPABILITIES,
      authCallback(
        params: AuthParams,
        done: (err: null, refusal?: { message: string; code: number }) => void,
      ) {
        if (params.user !== FAKE_MYSQL_USER || !provesPassword(params, FAKE_MYSQL_PASSWORD)) {
          done(null, {
            message: `Access denied for user '${params.user}'@'localhost' (using password: YES)`,
            code: ER_ACCESS_DENIED_ERROR,
          });
          return;
        }
        if (params.database !== FAKE_MYSQL_DATABASE) {
          done(null, { message: `Unknown database '${params.database}'`, code: ER_BAD_DB_ERROR });
          return;
        }
        done(null);
        // The OK just went out; the next client command starts again at 0.
        conn.sequenceId = 0;
      },
    });
    const answer = (sql: string) => {
      queries.push(sql);
      if (OK_STATEMENTS.some((re) => re.test(sql))) {
        conn.writeOk();
        conn.sequenceId = 0;
        return;
      }
      const result = (columns: FakeMysqlTable['columns'], rows: FakeMysqlTable['rows']): void => {
        conn.writeColumns(columns.map(columnDefinition));
        for (const row of rows) conn.writeTextRow(row);
        conn.writeEof();
        conn.sequenceId = 0;
      };
      const reads: [RegExp, (t: FakeMysqlTable) => void][] = [
        [SELECT_TABLE, (t) => result(t.columns, t.rows)],
        [DESCRIBE_TABLE, (t) => result(t.columns, [])],
        [
          SHOW_COLUMNS,
          (t) =>
            result(
              SHOW_COLUMNS_RESULT,
              t.columns.map((c) => [c.name, COLUMN_TYPES[c.type].sql, 'YES', '', null, '']),
            ),
        ],
        [COUNT_ROWS, (t) => result([{ name: 'n', type: 'LONGLONG' }], [[String(t.rows.length)]])],
        [
          ANY_ROW,
          (t) => result([{ name: 'found', type: 'LONGLONG' }], [[t.rows.length > 0 ? '1' : '0']]),
        ],
      ];
      for (const [re, answerWith] of reads) {
        const named = re.exec(sql);
        if (named === null) continue;
        const name = named[1] as string;
        const table = tables.get(name);
        if (table === undefined) {
          conn.writeError({
            message: `Table '${FAKE_MYSQL_DATABASE}.${name}' doesn't exist`,
            code: ER_NO_SUCH_TABLE,
          });
          conn.sequenceId = 0;
        } else {
          answerWith(table);
        }
        return;
      }
      if (sql.trim().toLowerCase() !== 'select 1') {
        conn.writeError({
          message: `the fake does not run: ${sql}`,
          code: ER_PARSE_ERROR,
        });
        conn.sequenceId = 0;
        return;
      }
      conn.writeColumns([
        {
          catalog: 'def',
          schema: '',
          table: '',
          orgTable: '',
          name: '1',
          orgName: '',
          characterSet: CHARSET_BINARY,
          columnLength: 1,
          columnType: COLUMN_TYPE_LONGLONG,
          flags: 0x81,
          decimals: 0,
        },
      ]);
      conn.writeTextRow([1]);
      conn.writeEof();
      conn.sequenceId = 0;
    };
    conn.on('query', answer);
    // `mysql2`'s server half hands a text statement that starts with SET to
    // `stmt_prepare`, not `query`. A real prepare (COM_STMT_PREPARE) lands
    // here too, and the fake refuses it as it refuses any statement it does
    // not run.
    conn.on('stmt_prepare', answer);
  });

  const net = (server as unknown as { _server: NetServer })._server;
  await new Promise<void>((resolve, reject) => {
    net.once('error', reject);
    net.listen(0, '127.0.0.1', () => resolve());
  });
  const address = net.address() as AddressInfo;

  return {
    host: '127.0.0.1',
    port: address.port,
    queries,
    put: (name, table) => {
      tables.set(name, table);
    },
    close: () =>
      new Promise<void>((resolve) => {
        net.close(() => resolve());
      }),
  };
}
