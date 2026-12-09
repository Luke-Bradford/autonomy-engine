import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  COPY_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  type DatasetKind,
} from '@autonomy-studio/shared';
import {
  createMysqlAdapter,
  defaultMysqlClientFactory,
  describeMysqlDatasetColumns,
  mysqlAdapter,
  mysqlCivilValue,
  readMysqlDatasetBatches,
  resolveMysqlDatasetAddress,
  type MysqlClient,
  type MysqlClientFactory,
  type MysqlDatasetRead,
} from '../mysql.js';
import { DatasetIoError } from '../dataset-io-error.js';
import { storeDataType, TABLE_CATALOG_SQL } from '../../datamove/preview.js';
import type { ActivityContext, ActivityEvent, ResolvedDataset } from '../types.js';
import {
  FAKE_MYSQL_DATABASE,
  FAKE_MYSQL_PASSWORD,
  FAKE_MYSQL_USER,
  startFakeMysql,
  type FakeMysql,
} from '../../conformance/fake-mysql.js';
import { cleanupTempRoots, rowsOf, seedSink, tempRoot, writableConfig } from './sqlite-fixtures.js';

/**
 * #1406 OR15 S4b — the `mysql` READER: `table` and `query` datasets read as a
 * Copy source, by Lookup (and so Preview) and by Get metadata.
 *
 * Two halves, for `postgres.test.ts`'s reason. A recording client asserts what
 * is a translation written here: the statements sent, the session's order, the
 * batch boundaries, the refusals and the failure classes. The real driver over
 * the in-process fake server (`conformance/fake-mysql.ts`) asserts what only
 * `mysql2` can show: that the stream and the date parsing work on its rows, and
 * that a copy lands them in a real sqlite table.
 */

afterEach(cleanupTempRoots);

const CONFIG = {
  host: 'db.example.test',
  port: 3307,
  database: 'app',
  user: 'app_ro',
  sslmode: 'require' as const,
  statementTimeoutMs: 9_000,
};
const SECRET = 's3cr3t-pw';

interface Script {
  /** Rows the streamed statement yields, in order. */
  readonly rows?: readonly Record<string, unknown>[];
  /** Thrown by the stream after its rows. */
  readonly streamError?: unknown;
  /** Answers to `query`, by a test on the SQL. */
  readonly answers?: readonly {
    match: RegExp;
    rows?: Record<string, unknown>[];
    fields?: string[];
    error?: unknown;
  }[];
  readonly connectError?: unknown;
}

interface Recorder {
  created: number;
  readonly queries: { sql: string; timeoutMs: number; values?: readonly unknown[] }[];
  readonly streamed: string[];
  /** Rows the stream handed over before the reader stopped pulling. */
  pulled: number;
  ended: number;
  destroyed: number;
}

function scripted(script: Script = {}): { rec: Recorder; factory: MysqlClientFactory } {
  const rec: Recorder = {
    created: 0,
    queries: [],
    streamed: [],
    pulled: 0,
    ended: 0,
    destroyed: 0,
  };
  const factory: MysqlClientFactory = async () => {
    rec.created += 1;
    if (script.connectError !== undefined) throw script.connectError;
    const client: MysqlClient = {
      async query(sql, timeoutMs, values) {
        rec.queries.push({ sql, timeoutMs, ...(values === undefined ? {} : { values }) });
        const answer = script.answers?.find((a) => a.match.test(sql));
        if (answer?.error !== undefined) throw answer.error;
        return { rows: answer?.rows ?? [], fields: answer?.fields ?? [] };
      },
      stream(sql) {
        rec.streamed.push(sql);
        const rows = script.rows ?? [];
        return (async function* () {
          for (const row of rows) {
            rec.pulled += 1;
            yield row;
          }
          if (script.streamError !== undefined) throw script.streamError;
        })();
      },
      async end() {
        rec.ended += 1;
      },
      destroy() {
        rec.destroyed += 1;
      },
    };
    return client;
  };
  return { rec, factory };
}

function read(
  factory: MysqlClientFactory,
  kind: DatasetKind,
  config: Record<string, unknown>,
  over: Partial<MysqlDatasetRead> = {},
): MysqlDatasetRead {
  return {
    connectionConfig: CONFIG,
    secret: SECRET,
    datasetKind: kind,
    datasetConfig: config,
    createClient: factory,
    ...over,
  };
}

async function drain(iterable: AsyncIterable<readonly Record<string, unknown>[]>) {
  const batches: (readonly Record<string, unknown>[])[] = [];
  for await (const batch of iterable) batches.push(batch);
  return batches;
}

async function refusal(promise: Promise<unknown>): Promise<DatasetIoError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(DatasetIoError);
    return err as DatasetIoError;
  }
  throw new Error('expected a refusal');
}

function mysqlError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

const rowsOfN = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));

describe('readMysqlDatasetBatches (#1406 OR15 S4b)', () => {
  it('reads a table in a read-only transaction pinned to UTC, then rolls back and closes', async () => {
    const { rec, factory } = scripted({ rows: rowsOfN(3) });
    const batches = await drain(
      readMysqlDatasetBatches(read(factory, 'table', { table: 'orders' })),
    );
    expect(batches).toEqual([rowsOfN(3)]);
    expect(rec.queries.map((q) => q.sql)).toEqual([
      "SET time_zone = '+00:00'",
      'START TRANSACTION READ ONLY',
      'ROLLBACK',
    ]);
    expect(rec.streamed).toEqual(['SELECT * FROM `orders`']);
    expect(rec.ended).toBe(1);
    expect(rec.destroyed).toBe(0);
  });

  it('quotes a schema-qualified table with backticks', async () => {
    const { rec, factory } = scripted();
    await drain(
      readMysqlDatasetBatches(read(factory, 'table', { schema: 'sales', table: 'Orders' })),
    );
    expect(rec.streamed).toEqual(['SELECT * FROM `sales`.`Orders`']);
  });

  it('cuts the stream into batches of the size asked for', async () => {
    const { factory } = scripted({ rows: rowsOfN(10) });
    const batches = await drain(
      readMysqlDatasetBatches(read(factory, 'table', { table: 't' }, { batchRows: 4 })),
    );
    expect(batches.map((b) => b.length)).toEqual([4, 4, 2]);
  });

  it('runs a query dataset as written', async () => {
    const { rec, factory } = scripted({ rows: [{ n: 1 }] });
    await drain(readMysqlDatasetBatches(read(factory, 'query', { sql: 'select 1 as n' })));
    expect(rec.streamed).toEqual(['select 1 as n']);
  });

  it('destroys the session, rather than draining it, when the reader stops early', async () => {
    const { rec, factory } = scripted({ rows: rowsOfN(50) });
    for await (const batch of readMysqlDatasetBatches(
      read(factory, 'table', { table: 't' }, { batchRows: 5 }),
    )) {
      expect(batch).toHaveLength(5);
      break;
    }
    expect(rec.destroyed).toBe(1);
    expect(rec.ended).toBe(0);
    expect(rec.pulled).toBeLessThan(50);
  });

  it('refuses a name that is not a bare identifier before connecting', async () => {
    const { rec, factory } = scripted();
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'table', { table: 'a`; drop table b' }))),
    );
    expect(err.kind).toBe('permanent');
    expect(rec.created).toBe(0);
  });

  it('refuses a trailing semicolon on a query, before connecting', async () => {
    const { rec, factory } = scripted();
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'query', { sql: 'select 1;' }))),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/ends in a semicolon/);
    expect(rec.created).toBe(0);
  });

  it('refuses declared parameters, which this slice does not bind yet', async () => {
    const { rec, factory } = scripted();
    const err = await refusal(
      drain(
        readMysqlDatasetBatches(
          read(factory, 'query', { sql: 'select * from t where id = :id', parameters: { id: 1 } }),
        ),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/parameters/);
    expect(rec.created).toBe(0);
  });

  it('refuses a dataset kind a mysql connection does not hold', async () => {
    const { factory } = scripted();
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'delimited', { path: '/x.csv' }))),
    );
    expect(err.message).toMatch(/a mysql connection holds table and query datasets/);
  });

  it('refuses a missing password without making a client', async () => {
    const { rec, factory } = scripted();
    for (const secret of [null, '']) {
      const err = await refusal(
        drain(readMysqlDatasetBatches(read(factory, 'table', { table: 't' }, { secret }))),
      );
      expect(err.message).toMatch(/no secret/);
    }
    expect(rec.created).toBe(0);
  });

  it('scrubs the password from a driver failure and keeps a dropped connection retryable', async () => {
    const { rec, factory } = scripted({
      rows: rowsOfN(2),
      streamError: mysqlError('PROTOCOL_CONNECTION_LOST', `lost the link while using ${SECRET}`),
    });
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'table', { table: 't' }))),
    );
    expect(err.kind).toBe('transient');
    expect(err.message).not.toContain(SECRET);
    expect(err.message).toMatch(/the source could not be read/);
    expect(rec.destroyed).toBe(1);
  });

  it('classifies a missing table as permanent', async () => {
    const { factory } = scripted({
      streamError: mysqlError('ER_NO_SUCH_TABLE', "Table 'app.t' doesn't exist"),
    });
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'table', { table: 't' }))),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/doesn't exist/);
  });

  it('classifies a refused connect as transient, named as the connect', async () => {
    const { factory } = scripted({
      connectError: mysqlError('ECONNREFUSED', 'connect ECONNREFUSED'),
    });
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'table', { table: 't' }))),
    );
    expect(err.kind).toBe('transient');
    expect(err.message).toMatch(/cannot reach the mysql server/);
  });

  it('stops at a cancelled signal before connecting', async () => {
    const { rec, factory } = scripted();
    const ac = new AbortController();
    ac.abort();
    const err = await refusal(
      drain(readMysqlDatasetBatches(read(factory, 'table', { table: 't' }, { signal: ac.signal }))),
    );
    expect(err.kind).toBe('cancelled');
    expect(rec.created).toBe(0);
  });
});

describe('describeMysqlDatasetColumns (#1406 OR15 S4b)', () => {
  it('reads the columns through a LIMIT 0 wrap, without reading a row', async () => {
    const { rec, factory } = scripted({
      answers: [{ match: /LIMIT 0$/, fields: ['id', 'name', 'id'] }],
    });
    const columns = await describeMysqlDatasetColumns(
      read(factory, 'query', { sql: 'select id, name, id from t' }),
    );
    expect(columns).toEqual(['id', 'name', 'id']);
    expect(rec.queries.at(-1)?.sql).toBe(
      'SELECT * FROM (select id, name, id from t) AS `__studio_src` LIMIT 0',
    );
    expect(rec.streamed).toEqual([]);
    expect(rec.ended).toBe(1);
  });
});

describe('mysqlCivilValue (#1406 OR15 S4b)', () => {
  it('reads a DATETIME and a DATE as UTC, so the digits survive any server TZ', () => {
    expect(mysqlCivilValue('2026-07-15 13:45:00')).toEqual(new Date('2026-07-15T13:45:00.000Z'));
    expect(mysqlCivilValue('2026-07-15')).toEqual(new Date('2026-07-15T00:00:00.000Z'));
  });

  it('truncates microseconds to milliseconds', () => {
    expect(mysqlCivilValue('2026-07-15 13:45:00.123999')).toEqual(
      new Date('2026-07-15T13:45:00.123Z'),
    );
  });

  it("hands back MySQL's text for a value no Date can hold", () => {
    for (const text of ['0000-00-00 00:00:00', '0000-00-00', '2026-00-10', '2026-02-30']) {
      expect(mysqlCivilValue(text)).toBe(text);
    }
  });
});

describe('Lookup and Get metadata on mysql (#1406 OR15 S4b)', () => {
  const dataset = (kind: DatasetKind, config: Record<string, unknown>): ResolvedDataset => ({
    id: 'ds-1',
    name: 'src',
    kind,
    config,
    columns: [],
  });
  const ctx = (activityType: string, input: Record<string, unknown>, source: ResolvedDataset) =>
    ({
      runId: 'run-1',
      nodeId: 'n1',
      attemptId: 'a1',
      activityType,
      input,
      connectionConfig: CONFIG,
      datasets: { source },
      signal: new AbortController().signal,
    }) as unknown as ActivityContext;

  async function terminal(events: AsyncIterable<ActivityEvent>): Promise<ActivityEvent> {
    let last: ActivityEvent | undefined;
    for await (const event of events) last = event;
    if (last === undefined) throw new Error('no event');
    return last;
  }

  it('Lookup reads the rows through the same reader', async () => {
    const { rec, factory } = scripted({ rows: [{ id: 1 }, { id: 2 }] });
    const end = await terminal(
      createMysqlAdapter(factory).runActivity(
        ctx(LOOKUP_ACTIVITY_TYPE, {}, dataset('table', { table: 't' })),
        SECRET,
      ),
    );
    expect(end).toMatchObject({ type: 'succeeded', outputs: { rows: [{ id: 1 }, { id: 2 }] } });
    expect(rec.streamed).toEqual(['SELECT * FROM `t`']);
  });

  it("Get metadata reads a table's columns and row count in one session", async () => {
    const { rec, factory } = scripted({
      answers: [
        {
          match: /^SHOW COLUMNS/,
          rows: [
            { Field: 'id', Type: 'bigint unsigned', Null: 'NO' },
            { Field: 'placed', Type: 'datetime(3)', Null: 'YES' },
          ],
        },
        { match: /count\(\*\)/i, rows: [{ n: 7 }] },
      ],
    });
    const end = await terminal(
      createMysqlAdapter(factory).runActivity(
        ctx(
          GET_METADATA_ACTIVITY_TYPE,
          { fieldList: ['exists', 'structure', 'columnCount', 'rowCount'] },
          dataset('table', { schema: 'sales', table: 'orders' }),
        ),
        SECRET,
      ),
    );
    expect(end).toMatchObject({
      type: 'succeeded',
      outputs: {
        exists: true,
        structure: [
          { name: 'id', type: 'bigint unsigned' },
          { name: 'placed', type: 'datetime(3)' },
        ],
        columnCount: 2,
        rowCount: 7,
      },
    });
    expect(rec.queries.map((q) => q.sql)).toEqual([
      "SET time_zone = '+00:00'",
      'START TRANSACTION READ ONLY',
      'SHOW COLUMNS FROM `sales`.`orders`',
      'SELECT COUNT(*) AS n FROM `sales`.`orders`',
    ]);
    expect(rec.created).toBe(1);
    expect(rec.ended).toBe(1);
  });

  it('Get metadata says a table that is not there does not exist', async () => {
    const { factory } = scripted({
      answers: [
        {
          match: /^SHOW COLUMNS/,
          error: mysqlError('ER_NO_SUCH_TABLE', "Table 'app.gone' doesn't exist"),
        },
      ],
    });
    const end = await terminal(
      createMysqlAdapter(factory).runActivity(
        ctx(
          GET_METADATA_ACTIVITY_TYPE,
          { fieldList: ['exists'] },
          dataset('table', { table: 'gone' }),
        ),
        SECRET,
      ),
    );
    expect(end).toMatchObject({ type: 'succeeded', outputs: { exists: false } });
  });

  it('Get metadata refuses a table the user may not read', async () => {
    const { factory } = scripted({
      answers: [
        {
          match: /^SHOW COLUMNS/,
          error: mysqlError('ER_TABLEACCESS_DENIED_ERROR', 'SELECT command denied'),
        },
      ],
    });
    const end = await terminal(
      createMysqlAdapter(factory).runActivity(
        ctx(
          GET_METADATA_ACTIVITY_TYPE,
          { fieldList: ['exists'] },
          dataset('table', { table: 't' }),
        ),
        SECRET,
      ),
    );
    expect(end).toMatchObject({ type: 'failed', kind: 'permanent' });
    expect(JSON.stringify(end)).toMatch(/cannot read the table 't'/);
  });

  it('Script is still refused: it is a later slice', async () => {
    const end = await terminal(
      mysqlAdapter.runActivity(ctx('script', {}, dataset('table', { table: 't' })), SECRET),
    );
    expect(end).toMatchObject({ type: 'failed', kind: 'permanent' });
  });
});

describe('resolveMysqlDatasetAddress (#1406 OR15 S4b)', () => {
  const dataset = (kind: DatasetKind, config: Record<string, unknown>): ResolvedDataset => ({
    id: 'ds-1',
    name: 'src',
    kind,
    config,
    columns: [],
  });

  it("names the store by host, port and database, and the table by the catalog's spelling", async () => {
    const { factory } = scripted({
      answers: [
        { match: /@@server_uuid/, rows: [{ id: 'uuid-1' }] },
        { match: /information_schema\.tables/, rows: [{ s: 'sales', t: 'Orders' }] },
      ],
    });
    const address = await resolveMysqlDatasetAddress({
      connectionConfig: CONFIG,
      dataset: dataset('table', { schema: 'sales', table: 'orders' }),
      secret: SECRET,
      createClient: factory,
    });
    expect(address).toEqual({
      kind: 'mysql',
      store: 'db.example.test:3307/app',
      storeIdentity: 'uuid-1',
      object: 'sales.Orders',
    });
  });

  it('degrades to null, never a refusal, when the server will not say', async () => {
    const { factory } = scripted({
      answers: [
        {
          match: /@@server_uuid|information_schema/,
          error: mysqlError('ER_UNKNOWN_SYSTEM_VARIABLE', 'no server_uuid'),
        },
      ],
    });
    const address = await resolveMysqlDatasetAddress({
      connectionConfig: CONFIG,
      dataset: dataset('query', { sql: 'select 1' }),
      secret: SECRET,
      createClient: factory,
    });
    expect(address).toMatchObject({ storeIdentity: null, object: null });
  });
});

describe('the store catalog for mysql (#1406 OR15 S4b)', () => {
  it("lists the connection database's tables, schema left to the connection", () => {
    expect(TABLE_CATALOG_SQL.mysql).toMatch(/table_schema = DATABASE\(\)/);
  });

  it("maps MySQL's column types to the types a copy declares", () => {
    const cases: [string, string][] = [
      ['int(11)', 'integer'],
      ['bigint unsigned', 'integer'],
      ['tinyint(1)', 'integer'],
      ['decimal(10,2)', 'number'],
      ['double', 'number'],
      ['varchar(255)', 'string'],
      ['json', 'string'],
      ['date', 'date'],
      ['datetime(3)', 'timestamp'],
      ['timestamp', 'timestamp'],
      ['varbinary(16)', 'binary'],
      ['longblob', 'binary'],
    ];
    for (const [type, expected] of cases)
      expect([type, storeDataType('mysql', type)]).toEqual([type, expected]);
  });
});

describe('a mysql source over the real driver (#1406 OR15 S4b)', () => {
  let fake: FakeMysql;
  beforeAll(async () => {
    fake = await startFakeMysql({
      orders: {
        columns: [
          { name: 'id', type: 'LONGLONG' },
          { name: 'name', type: 'VAR_STRING' },
          { name: 'placed', type: 'DATETIME' },
          { name: 'due', type: 'DATE' },
        ],
        rows: [
          ['1', 'ada', '2026-07-15 13:45:00', '2026-07-20'],
          ['2', 'grace', '0000-00-00 00:00:00', null],
          ['3', null, '2026-01-02 03:04:05.678', '2026-01-09'],
        ],
      },
    });
  });
  afterAll(async () => {
    await fake?.close();
  });

  const config = () => ({
    host: fake.host,
    port: fake.port,
    database: FAKE_MYSQL_DATABASE,
    user: FAKE_MYSQL_USER,
    sslmode: 'disable',
  });

  it('streams the rows with dates as UTC and integers as numbers', async () => {
    const batches = await drain(
      readMysqlDatasetBatches({
        connectionConfig: config(),
        secret: FAKE_MYSQL_PASSWORD,
        datasetKind: 'table',
        datasetConfig: { table: 'orders' },
        createClient: defaultMysqlClientFactory,
        batchRows: 2,
      }),
    );
    expect(batches.map((b) => b.length)).toEqual([2, 1]);
    expect(batches.flat()).toEqual([
      {
        id: 1,
        name: 'ada',
        placed: new Date('2026-07-15T13:45:00.000Z'),
        due: new Date('2026-07-20T00:00:00.000Z'),
      },
      { id: 2, name: 'grace', placed: '0000-00-00 00:00:00', due: null },
      {
        id: 3,
        name: null,
        placed: new Date('2026-01-02T03:04:05.678Z'),
        due: new Date('2026-01-09T00:00:00.000Z'),
      },
    ]);
  });

  it('copies the table into a sqlite table, end to end', async () => {
    const root = tempRoot('copy-mysql-');
    const sinkPath = seedSink(root, 'dst.db');
    const db = new Database(sinkPath);
    db.exec('CREATE TABLE out (id INTEGER, name TEXT)');
    db.close();
    const events: ActivityEvent[] = [];
    for await (const event of mysqlAdapter.runActivity(
      {
        runId: 'run-1',
        nodeId: 'n1',
        attemptId: 'a1',
        activityType: COPY_ACTIVITY_TYPE,
        input: {
          mapping: [
            { source: 'id', sink: 'id', type: 'integer' },
            { source: 'name', sink: 'name', type: 'string' },
          ],
        },
        connectionConfig: config(),
        sink: { kind: 'sqlite', connectionConfig: writableConfig(root, sinkPath) },
        datasets: {
          source: {
            id: 'ds-1',
            name: 'orders',
            kind: 'table',
            config: { table: 'orders' },
            columns: [],
          },
          sink: { id: 'ds-2', name: 'out', kind: 'table', config: { table: 'out' }, columns: [] },
        },
        signal: new AbortController().signal,
      } as unknown as ActivityContext,
      FAKE_MYSQL_PASSWORD,
    )) {
      events.push(event);
    }
    const end = events.at(-1);
    expect(end, JSON.stringify(end)).toMatchObject({
      type: 'succeeded',
      outputs: { rowsRead: 3, rowsWritten: 3 },
    });
    expect(rowsOf(sinkPath, 'SELECT id, name FROM out ORDER BY id')).toEqual([
      { id: 1, name: 'ada' },
      { id: 2, name: 'grace' },
      { id: 3, name: null },
    ]);
  });
});
