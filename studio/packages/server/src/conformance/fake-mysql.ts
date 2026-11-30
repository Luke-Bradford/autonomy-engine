import { createHash } from 'node:crypto';
import type { AddressInfo, Server as NetServer } from 'node:net';
import mysql from 'mysql2';

/**
 * #1406 OR15 S4a — a small MySQL server for tests, built on `mysql2`'s own
 * server half: one user, one database, `mysql_native_password` sign-in that
 * CHECKS the password (a wrong one is refused with 1045, as MySQL refuses it),
 * and one statement, `select 1`. It offers no TLS, so a client that asks for
 * TLS is refused the way a server without it refuses one.
 *
 * Enough for the probe. The reader and the writer slices grow it, or move the
 * bench to a real MySQL service.
 */

export const FAKE_MYSQL_USER = 'studio';
export const FAKE_MYSQL_PASSWORD = 'fake-mysql-password';
export const FAKE_MYSQL_DATABASE = 'bench';

/** MySQL's error numbers for the refusals the fake makes. */
const ER_ACCESS_DENIED_ERROR = 1045;
const ER_BAD_DB_ERROR = 1049;
const ER_PARSE_ERROR = 1064;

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

export interface FakeMysql {
  readonly host: string;
  readonly port: number;
  /** Every statement a client sent, in order. */
  readonly queries: readonly string[];
  close(): Promise<void>;
}

/** The part of `mysql2`'s server-side connection the fake drives. Its
 * published typings do not describe the server half. */
interface ServerConnection {
  /** The packet counter. MySQL restarts it at 0 for each client command;
   * `mysql2`'s server half does not, so the fake resets it itself. */
  sequenceId: number;
  serverHandshake(args: Record<string, unknown>): void;
  on(event: 'query', listener: (sql: string) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  writeColumns(columns: readonly Record<string, unknown>[]): void;
  writeTextRow(values: readonly unknown[]): void;
  writeEof(): void;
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

export async function startFakeMysql(): Promise<FakeMysql> {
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
      characterSet: 33,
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
    conn.on('query', (sql) => {
      queries.push(sql);
      if (sql.trim().toLowerCase() !== 'select 1') {
        conn.writeError({
          message: `the fake runs only select 1, not: ${sql}`,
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
    });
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
    close: () =>
      new Promise<void>((resolve) => {
        net.close(() => resolve());
      }),
  };
}
