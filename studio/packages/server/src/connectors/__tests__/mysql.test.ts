import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectionKindRequiresSecret,
  deriveSecretStatus,
  DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
  DEFAULT_MYSQL_PORT,
  DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS,
  mysqlConnectionConfigSchema,
} from '@autonomy-studio/shared';
import {
  createMysqlAdapter,
  mysqlAdapter,
  mysqlClientOptionsFor,
  type MysqlClient,
  type MysqlClientOptions,
} from '../mysql.js';
import {
  FAKE_MYSQL_DATABASE,
  FAKE_MYSQL_PASSWORD,
  FAKE_MYSQL_USER,
  startFakeMysql,
  type FakeMysql,
} from '../../conformance/fake-mysql.js';

/**
 * #1406 OR15 S4a — the `mysql` connector's probe. It moves no data yet.
 *
 * Hermetic for the reason `postgres.test.ts` gives: what is under test is a
 * TRANSLATION written here — a config to driver options, a driver error to an
 * operator's sentence — and a recording client can read both.
 */

const CONFIG = {
  host: 'db.example.test',
  port: 3307,
  database: 'app',
  user: 'app_ro',
  sslmode: 'require' as const,
  connectTimeoutMs: 4_000,
  statementTimeoutMs: 9_000,
};

interface Recorder {
  readonly options: MysqlClientOptions[];
  readonly queries: { sql: string; timeoutMs: number }[];
  ended: number;
}

/** A client factory that records what it was given and fails (or not) on demand. */
function recordingFactory(behaviour: { connectError?: unknown; queryError?: unknown } = {}) {
  const rec: Recorder = { options: [], queries: [], ended: 0 };
  const factory = async (options: MysqlClientOptions): Promise<MysqlClient> => {
    rec.options.push(options);
    if (behaviour.connectError !== undefined) throw behaviour.connectError;
    return {
      async query(sql: string, timeoutMs: number) {
        rec.queries.push({ sql, timeoutMs });
        if (behaviour.queryError !== undefined) throw behaviour.queryError;
        return { rows: [{ 1: 1 }], fields: ['1'] };
      },
      stream() {
        throw new Error('the probe does not stream');
      },
      async end() {
        rec.ended += 1;
      },
      destroy() {
        throw new Error('the probe closes politely');
      },
    };
  };
  return { rec, factory };
}

/** `CONFIG` with some keys left out. */
function without(...keys: (keyof typeof CONFIG)[]) {
  return Object.fromEntries(
    Object.entries(CONFIG).filter(([key]) => !keys.includes(key as keyof typeof CONFIG)),
  ) as typeof CONFIG;
}

function mysqlError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe('mysql connection config (#1406 OR15 S4a)', () => {
  it('requires host, database, user and a TLS mode', () => {
    expect(mysqlConnectionConfigSchema.safeParse(CONFIG).success).toBe(true);
    for (const key of ['host', 'database', 'user', 'sslmode'] as const) {
      expect(mysqlConnectionConfigSchema.safeParse(without(key)).success, key).toBe(false);
    }
    expect(mysqlConnectionConfigSchema.safeParse({ ...CONFIG, host: '' }).success).toBe(false);
  });

  it('bounds the port and offers the same three TLS modes postgres does', () => {
    expect(mysqlConnectionConfigSchema.safeParse({ ...CONFIG, port: 0 }).success).toBe(false);
    expect(mysqlConnectionConfigSchema.safeParse({ ...CONFIG, port: 65_536 }).success).toBe(false);
    for (const sslmode of ['disable', 'require', 'verify-full']) {
      expect(mysqlConnectionConfigSchema.safeParse({ ...CONFIG, sslmode }).success).toBe(true);
    }
    expect(mysqlConnectionConfigSchema.safeParse({ ...CONFIG, sslmode: 'prefer' }).success).toBe(
      false,
    );
  });

  it('needs a secret to be ready, as every credentialled store does', () => {
    expect(connectionKindRequiresSecret('mysql')).toBe(true);
    expect(deriveSecretStatus('mysql', null)).toBe('needs_secret');
    expect(deriveSecretStatus('mysql', 'sec_1')).toBe('ready');
  });
});

describe('mysqlClientOptionsFor (#1406 OR15 S4a)', () => {
  it('carries the config through, with the password beside it', () => {
    expect(mysqlClientOptionsFor(CONFIG, 'pw')).toEqual({
      host: 'db.example.test',
      port: 3307,
      database: 'app',
      user: 'app_ro',
      password: 'pw',
      ssl: { rejectUnauthorized: false },
      connectTimeout: 4_000,
    });
  });

  it('fills every default the config leaves out, so nothing is left to the driver', () => {
    const bare = without('port', 'connectTimeoutMs', 'statementTimeoutMs');
    const options = mysqlClientOptionsFor(bare, 'pw');
    expect(options.port).toBe(DEFAULT_MYSQL_PORT);
    expect(DEFAULT_MYSQL_PORT).toBe(3306);
    expect(options.connectTimeout).toBe(DEFAULT_MYSQL_CONNECT_TIMEOUT_MS);
    for (const [key, value] of Object.entries(options)) {
      expect(value, `${key} must be set`).not.toBeUndefined();
    }
  });

  it('maps each TLS mode by hand: off, encrypt only, encrypt and verify', () => {
    const ssl = (sslmode: 'disable' | 'require' | 'verify-full') =>
      mysqlClientOptionsFor({ ...CONFIG, sslmode }, 'pw').ssl;
    expect(ssl('disable')).toBe(false);
    expect(ssl('require')).toEqual({ rejectUnauthorized: false });
    expect(ssl('verify-full')).toEqual({ rejectUnauthorized: true });
  });
});

describe('mysqlAdapter.testConnection (#1406 OR15 S4a)', () => {
  it('refuses an invalid config as a sentence naming the field, before connecting', async () => {
    const { rec, factory } = recordingFactory();
    const result = await createMysqlAdapter(factory).testConnection({ ...CONFIG, host: '' }, 'pw');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failed probe');
    expect(result.error).toMatch(/^invalid mysql connection config: /);
    expect(result.error).toContain('host');
    expect(rec.options).toHaveLength(0);
  });

  it.each([
    ['null', null],
    ['empty', ''],
  ])('refuses a %s secret without connecting', async (_label, secret) => {
    const { rec, factory } = recordingFactory();
    const result = await createMysqlAdapter(factory).testConnection(CONFIG, secret);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failed probe');
    expect(result.error).toMatch(/no secret/);
    expect(rec.options).toHaveLength(0);
  });

  it('probes with a statement under the statement timeout, then closes', async () => {
    const { rec, factory } = recordingFactory();
    const result = await createMysqlAdapter(factory).testConnection(CONFIG, 'pw');
    expect(result).toEqual({ ok: true, probed: 'liveness' });
    expect(rec.queries).toEqual([{ sql: 'select 1', timeoutMs: 9_000 }]);
    expect(rec.ended).toBe(1);
  });

  it('uses the default statement timeout when the config sets none', async () => {
    const { rec, factory } = recordingFactory();
    await createMysqlAdapter(factory).testConnection(without('statementTimeoutMs'), 'pw');
    expect(rec.queries[0]?.timeoutMs).toBe(DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS);
  });

  it.each([
    [
      'ER_ACCESS_DENIED_ERROR',
      "Access denied for user 'app_ro'@'10.0.0.1' (using password: YES)",
      /refused that user or password/,
    ],
    ['ER_BAD_DB_ERROR', "Unknown database 'nope'", /no database of that name/],
    [
      'ER_DBACCESS_DENIED_ERROR',
      "Access denied for user 'app_ro'@'%' to database 'app'",
      /may not use that database/,
    ],
    ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:3307', /nothing is listening/],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND db.example.test', /does not resolve/],
    ['ETIMEDOUT', 'connect ETIMEDOUT', /did not answer before the connect timeout/],
    ['HANDSHAKE_NO_SSL_SUPPORT', 'Server does not support secure connection', /does not offer TLS/],
  ])('turns %s into a sentence', async (code, message, expected) => {
    const { factory } = recordingFactory({ connectError: mysqlError(code, message) });
    const result = await createMysqlAdapter(factory).testConnection(CONFIG, 'pw');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failed probe');
    expect(result.error).toMatch(expected);
  });

  it('says a statement timeout in words', async () => {
    const { factory } = recordingFactory({
      queryError: mysqlError('PROTOCOL_SEQUENCE_TIMEOUT', 'Query inactivity timeout'),
    });
    const result = await createMysqlAdapter(factory).testConnection(CONFIG, 'pw');
    expect(result).toEqual({
      ok: false,
      error: 'the server did not answer select 1 before the statement timeout',
    });
  });

  it('scrubs the password from a message it passes on', async () => {
    // An unmapped code: a mapped one returns a fixed sentence, which would pass
    // this test with the scrubbing deleted.
    const { factory } = recordingFactory({
      connectError: mysqlError('ER_UNKNOWN', 'internal error while connecting as app_ro/hunter2'),
    });
    const result = await createMysqlAdapter(factory).testConnection(CONFIG, 'hunter2');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failed probe');
    expect(result.error).not.toContain('hunter2');
    expect(result.error).toContain('internal error while connecting');
    expect(result.error).toContain('[redacted]');
  });

  it('closes the client when the probe query fails', async () => {
    const { rec, factory } = recordingFactory({ queryError: mysqlError('ER_X', 'boom') });
    await createMysqlAdapter(factory).testConnection(CONFIG, 'pw');
    expect(rec.ended).toBe(1);
  });

  it('still answers when closing the client throws', async () => {
    const factory = async (): Promise<MysqlClient> => ({
      query: async () => ({ rows: [], fields: [] }),
      stream: () => {
        throw new Error('the probe does not stream');
      },
      end: async () => {
        throw new Error('socket already gone');
      },
      destroy: () => {},
    });
    expect(await createMysqlAdapter(factory).testConnection(CONFIG, 'pw')).toEqual({
      ok: true,
      probed: 'liveness',
    });
  });

  it('resolves, never rejects, when the factory itself throws', async () => {
    const result = await createMysqlAdapter(() => {
      throw new Error('client construction blew up');
    }).testConnection(CONFIG, 'pw');
    expect(result).toEqual({ ok: false, error: 'client construction blew up' });
  });
});

describe('mysqlAdapter.runActivity (#1406 OR15 S4a)', () => {
  // S4b made Copy, Lookup and Get metadata read (`mysql-reader.test.ts`).
  it.each(['script', 'http_request'])(
    'refuses %s: a store runs no activity of its own',
    async (activityType) => {
      const events = [];
      for await (const event of mysqlAdapter.runActivity({ activityType } as never, 'pw')) {
        events.push(event);
      }
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'failed', kind: 'permanent' });
      expect(JSON.stringify(events[0])).toMatch(/STORE binding and runs no activity of its own/);
    },
  );
});

describe('mysqlAdapter.testConnection over the real driver (#1406 OR15 S4a)', () => {
  // The default factory, `mysql2` itself, against the in-process fake server:
  // what the recorder above cannot show is that the driver is handed options
  // it accepts and fails with the codes the sentences are keyed on.
  let fake: FakeMysql;
  beforeAll(async () => {
    fake = await startFakeMysql();
  });
  afterAll(async () => {
    await fake?.close();
  });

  const config = (over: Record<string, unknown> = {}) => ({
    host: fake.host,
    port: fake.port,
    database: FAKE_MYSQL_DATABASE,
    user: FAKE_MYSQL_USER,
    sslmode: 'disable',
    ...over,
  });

  it('signs in and runs select 1', async () => {
    const before = fake.queries.length;
    expect(await mysqlAdapter.testConnection(config(), FAKE_MYSQL_PASSWORD)).toEqual({
      ok: true,
      probed: 'liveness',
    });
    expect(fake.queries.slice(before)).toEqual(['select 1']);
  });

  it('says a wrong password in words', async () => {
    expect(await mysqlAdapter.testConnection(config(), 'not-the-password')).toEqual({
      ok: false,
      error: 'the server refused that user or password',
    });
  });

  it('says an unknown database in words', async () => {
    expect(
      await mysqlAdapter.testConnection(config({ database: 'nope' }), FAKE_MYSQL_PASSWORD),
    ).toEqual({ ok: false, error: 'the server has no database of that name' });
  });

  it('refuses to fall back to plaintext when TLS is required and the server has none', async () => {
    const result = await mysqlAdapter.testConnection(
      config({ sslmode: 'require' }),
      FAKE_MYSQL_PASSWORD,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failed probe');
    expect(result.error).toMatch(/does not offer TLS/);
  });
});
