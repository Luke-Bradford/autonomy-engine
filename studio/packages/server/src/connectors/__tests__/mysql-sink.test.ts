import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CopyWriteMode } from '@autonomy-studio/shared';
import { writeMysqlDatasetRows, type MysqlDatasetWrite } from '../mysql-sink.js';
import { defaultMysqlClientFactory, type MysqlClient, type MysqlClientFactory } from '../mysql.js';
import { DatasetIoError } from '../dataset-io-error.js';
import type { SinkValue } from '../sqlite-sink.js';
import {
  FAKE_MYSQL_DATABASE,
  FAKE_MYSQL_PASSWORD,
  FAKE_MYSQL_USER,
  startFakeMysql,
  type FakeMysql,
} from '../../conformance/fake-mysql.js';

/**
 * #1406 OR15 S4c — the `mysql` copy SINK: Append and Overwrite into a table,
 * in one transaction, with Skip incompatible rows and Verify after copy.
 *
 * A scripted client asserts the translation written here: the statements and
 * their order, the values as the statement carries them, the refusals and the
 * failure classes. The real driver over the in-process fake server asserts
 * that `mysql2` carries the statements and the counts back.
 */

const CONFIG = {
  host: 'db.example.test',
  database: 'app',
  user: 'app_rw',
  sslmode: 'require' as const,
  statementTimeoutMs: 9_000,
  writable: true,
};
const SECRET = 's3cr3t-pw';

interface Answer {
  readonly match: RegExp;
  readonly rows?: Record<string, unknown>[];
  readonly affectedRows?: number | ((sql: string) => number);
  readonly info?: string | ((sql: string) => string);
  readonly error?: unknown | ((sql: string) => unknown);
}

/** The catalog answers for a writable InnoDB table `app`.`t` with columns a, b. */
const TABLE_ANSWERS: readonly Answer[] = [
  {
    match: /FROM information_schema\.tables/,
    rows: [{ s: 'app', t: 't', type: 'BASE TABLE', engine: 'InnoDB' }],
  },
  {
    match: /FROM information_schema\.columns/,
    rows: [
      { name: 'a', nullable: 'NO', extra: '' },
      { name: 'b', nullable: 'YES', extra: '' },
    ],
  },
  { match: /FROM information_schema\.triggers/, rows: [{ n: 0 }] },
];

/** An INSERT's tuple count: one per `), (`, plus one. */
const tuplesIn = (sql: string): number => sql.split('), (').length;

function scripted(answers: readonly Answer[] = []) {
  const rec = { created: 0, queries: [] as string[], ended: 0, destroyed: 0 };
  const all = [
    ...answers,
    ...TABLE_ANSWERS,
    { match: /^INSERT INTO/, affectedRows: (sql: string) => tuplesIn(sql) },
    { match: /^DELETE FROM/, affectedRows: 0 },
  ];
  const factory: MysqlClientFactory = async () => {
    rec.created += 1;
    const client: MysqlClient = {
      async query(sql) {
        rec.queries.push(sql);
        const answer = all.find((a) => a.match.test(sql));
        if (answer?.error !== undefined) {
          const error = typeof answer.error === 'function' ? answer.error(sql) : answer.error;
          if (error !== undefined) throw error;
        }
        const affected =
          typeof answer?.affectedRows === 'function'
            ? answer.affectedRows(sql)
            : answer?.affectedRows;
        const info = typeof answer?.info === 'function' ? answer.info(sql) : answer?.info;
        return {
          rows: answer?.rows ?? [],
          fields: [],
          ...(affected === undefined ? {} : { affectedRows: affected }),
          ...(info === undefined ? {} : { info }),
        };
      },
      stream() {
        throw new Error('the writer does not stream');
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

function write(
  factory: MysqlClientFactory,
  over: Partial<MysqlDatasetWrite> = {},
): MysqlDatasetWrite {
  return {
    createClient: factory,
    connectionConfig: CONFIG,
    secret: SECRET,
    datasetKind: 'table',
    datasetConfig: { table: 't' },
    columns: ['a', 'b'],
    nullOnError: [],
    mode: 'append',
    ...over,
  };
}

async function* batchesOf(
  ...batches: readonly Record<string, SinkValue>[][]
): AsyncIterable<readonly Record<string, SinkValue>[]> {
  for (const batch of batches) yield batch;
}

async function refusal(promise: Promise<unknown>): Promise<DatasetIoError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof DatasetIoError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

const ROWS = [
  { a: 1, b: "it's" },
  { a: 2, b: null },
];

describe('writeMysqlDatasetRows — refusals before a session (#1406 OR15 S4c)', () => {
  it.each<[string, Partial<MysqlDatasetWrite>, RegExp]>([
    [
      'a connection not marked writable',
      { connectionConfig: { ...CONFIG, writable: false } },
      /not marked `writable`/,
    ],
    [
      'a query dataset',
      { datasetKind: 'query', datasetConfig: { sql: 'select 1' } },
      /no insert target/,
    ],
    ['no mapped columns', { columns: [] }, /at least one mapped column/],
    [
      'Skip incompatible rows with Upsert',
      { mode: 'upsert', onRowRejected: () => {} },
      /Skip incompatible rows does not apply to Upsert/,
    ],
    [
      'Verify after copy with Upsert',
      { mode: 'upsert', verifyBeforeCommit: () => null },
      /Verify after copy does not apply to Upsert/,
    ],
    ['Truncate then insert', { mode: 'truncate' }, /TRUNCATE commits at once/],
    [
      'a Pre-copy script',
      { preCopyScript: { sql: 'DELETE FROM t', parameters: {} } },
      /Pre-copy script on a mysql sink is not built yet/,
    ],
    [
      'Auto-create',
      { autoCreate: [{ name: 'a', type: 'integer' }] },
      /Auto-create on a mysql sink is not built yet/,
    ],
    ['a missing secret', { secret: null }, /needs a password/],
  ])('refuses %s, permanently', async (_name, over, reason) => {
    const { rec, factory } = scripted();
    const err = await refusal(writeMysqlDatasetRows(write(factory, over), batchesOf(ROWS)));
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(reason);
    expect(rec.queries).toEqual([]);
  });
});

describe('writeMysqlDatasetRows — the write (#1406 OR15 S4c)', () => {
  it('appends in one transaction on a strict session, the values escaped by the driver', async () => {
    const { rec, factory } = scripted();
    const ticks: number[] = [];
    const out = await writeMysqlDatasetRows(
      write(factory, { onBatch: (n) => ticks.push(n) }),
      batchesOf(ROWS, [{ a: 3, b: 'x' }]),
    );
    expect(out).toEqual({ rowsWritten: 3 });
    expect(ticks).toEqual([2, 3]);
    expect(rec.queries[0]).toBe("SET time_zone = '+00:00'");
    expect(rec.queries[1]).toMatch(/^SET SESSION sql_mode = 'STRICT_ALL_TABLES,/);
    expect(rec.queries[1]).not.toMatch(/NO_BACKSLASH_ESCAPES/);
    expect(rec.queries.slice(2, 4)).toEqual(['START TRANSACTION', 'SELECT * FROM `t` LIMIT 0']);
    expect(rec.queries.filter((q) => q.startsWith('INSERT'))).toEqual([
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'it\\'s'), (2, NULL)",
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (3, 'x')",
    ]);
    expect(rec.queries.at(-1)).toBe('COMMIT');
    expect(rec.queries).not.toContain('ROLLBACK');
    expect(rec.ended).toBe(1);
  });

  it('carries a bigint exactly, a boolean as TRUE/FALSE and bytes as a hex literal', async () => {
    const { rec, factory } = scripted();
    await writeMysqlDatasetRows(
      write(factory, { columns: ['a', 'b'] }),
      batchesOf([
        { a: 9007199254740993n, b: true },
        { a: 0, b: new Uint8Array([1, 255]) },
      ]),
    );
    expect(rec.queries.find((q) => q.startsWith('INSERT'))).toBe(
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (9007199254740993, true), (0, X'01ff')",
    );
  });

  it('names the table by the catalog spelling, the mapping matched case-insensitively', async () => {
    const { rec, factory } = scripted();
    await writeMysqlDatasetRows(
      write(factory, { columns: ['A', 'b'] }),
      batchesOf([{ A: 1, b: 'y' }]),
    );
    expect(rec.queries.find((q) => q.startsWith('INSERT'))).toBe(
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'y')",
    );
  });

  it('Overwrite deletes inside the transaction before the first row', async () => {
    const { rec, factory } = scripted();
    await writeMysqlDatasetRows(write(factory, { mode: 'overwrite' }), batchesOf(ROWS));
    const del = rec.queries.indexOf('DELETE FROM `app`.`t`');
    expect(del).toBeGreaterThan(rec.queries.indexOf('START TRANSACTION'));
    expect(del).toBeLessThan(rec.queries.findIndex((q) => q.startsWith('INSERT')));
  });

  it('Overwrite from an empty source empties the table and commits', async () => {
    const { rec, factory } = scripted();
    expect(await writeMysqlDatasetRows(write(factory, { mode: 'overwrite' }), batchesOf())).toEqual(
      {
        rowsWritten: 0,
      },
    );
    expect(rec.queries).toContain('DELETE FROM `app`.`t`');
    expect(rec.queries.at(-1)).toBe('COMMIT');
  });

  it('splits a large batch into statements under the byte budget', async () => {
    const { rec, factory } = scripted();
    const big = 'x'.repeat(300_000);
    const rows = Array.from({ length: 8 }, (_, i) => ({ a: i, b: big }));
    expect(await writeMysqlDatasetRows(write(factory), batchesOf(rows))).toEqual({
      rowsWritten: 8,
    });
    const inserts = rec.queries.filter((q) => q.startsWith('INSERT'));
    expect(inserts.length).toBeGreaterThan(1);
    for (const sql of inserts) expect(sql.length).toBeLessThan(1_400_000);
  });
});

describe('writeMysqlDatasetRows — Upsert (#1406 OR15 S4c-2)', () => {
  interface IndexRow {
    readonly name: string;
    readonly nonUnique?: number;
    readonly col: string | null;
    readonly part?: number | null;
  }
  const indexes = (...rows: IndexRow[]): Answer => ({
    match: /FROM information_schema\.statistics/,
    rows: rows.map((r) => ({
      name: r.name,
      nonUnique: r.nonUnique ?? 0,
      col: r.col,
      part: r.part ?? null,
    })),
  });
  /** What MySQL says of a multi-row INSERT: every row it took, and how many met a key. */
  const records: Answer = {
    match: /^INSERT INTO/,
    affectedRows: (sql) => tuplesIn(sql),
    info: (sql) => `Records: ${String(tuplesIn(sql))}  Duplicates: 1  Warnings: 0`,
  };
  const upsert = (over: Partial<MysqlDatasetWrite> = {}): Partial<MysqlDatasetWrite> => ({
    mode: 'upsert',
    ...over,
  });

  it('writes on the primary key with ON DUPLICATE KEY UPDATE, counted by the store', async () => {
    const { rec, factory } = scripted([indexes({ name: 'PRIMARY', col: 'a' }), records]);
    const ticks: number[] = [];
    const out = await writeMysqlDatasetRows(
      write(factory, upsert({ onBatch: (n) => ticks.push(n) })),
      batchesOf(ROWS, [{ a: 1, b: 'again' }]),
    );
    expect(out).toEqual({ rowsWritten: 3 });
    expect(ticks).toEqual([2, 3]);
    const stats = rec.queries.find((q) => q.includes('information_schema.statistics'));
    expect(stats).toMatch(/table_schema = 'app' AND table_name = 't'/);
    expect(rec.queries.filter((q) => q.startsWith('INSERT'))).toEqual([
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'it\\'s'), (2, NULL) " +
        'ON DUPLICATE KEY UPDATE `b` = VALUES(`b`)',
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'again') " +
        'ON DUPLICATE KEY UPDATE `b` = VALUES(`b`)',
    ]);
    expect(rec.queries.at(-1)).toBe('COMMIT');
    expect(rec.queries).not.toContain('DELETE FROM `app`.`t`');
  });

  it('a one-row statement, which MySQL reports without Records, counts as one row', async () => {
    const { factory } = scripted([
      indexes({ name: 'PRIMARY', col: 'a' }),
      { match: /^INSERT INTO/, affectedRows: 2 },
    ]);
    const out = await writeMysqlDatasetRows(
      write(factory, upsert()),
      batchesOf([{ a: 1, b: 'x' }], [{ a: 2, b: 'y' }]),
    );
    expect(out).toEqual({ rowsWritten: 2 });
  });

  it('refuses a statement of several rows that reports no Records, not guessing', async () => {
    const { rec, factory } = scripted([
      indexes({ name: 'PRIMARY', col: 'a' }),
      { match: /^INSERT INTO/, affectedRows: 3 },
    ]);
    const err = await refusal(writeMysqlDatasetRows(write(factory, upsert()), batchesOf(ROWS)));
    expect(err.message).toMatch(/did not report a row count for the Upsert into 't'/);
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });

  it('matches explicit Key columns to a unique index, case-insensitively', async () => {
    const { rec, factory } = scripted([indexes({ name: 'uq_b', col: 'b' }), records]);
    await writeMysqlDatasetRows(
      write(factory, upsert({ keyColumns: ['B'] })),
      batchesOf([{ a: 1, b: 'k' }]),
    );
    expect(rec.queries.find((q) => q.startsWith('INSERT'))).toBe(
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'k') ON DUPLICATE KEY UPDATE `a` = VALUES(`a`)",
    );
  });

  it('a composite key matches its index whatever order the Key columns are in', async () => {
    const { rec, factory } = scripted([
      indexes({ name: 'PRIMARY', col: 'a' }, { name: 'PRIMARY', col: 'b' }),
      records,
    ]);
    await writeMysqlDatasetRows(
      write(factory, upsert({ keyColumns: ['b', 'a'] })),
      batchesOf([{ a: 1, b: 'k' }]),
    );
    // Every mapped column is a key: an existing row is left as it is.
    expect(rec.queries.find((q) => q.startsWith('INSERT'))).toBe(
      "INSERT INTO `app`.`t` (`a`, `b`) VALUES (1, 'k') ON DUPLICATE KEY UPDATE `a` = `a`",
    );
  });

  it.each<[string, Answer, Partial<MysqlDatasetWrite>, RegExp]>([
    [
      'a table with no primary key and no Key columns',
      indexes(),
      {},
      /Upsert needs Key columns: 't' has no primary key/,
    ],
    [
      'Key columns no unique index covers exactly',
      indexes({ name: 'PRIMARY', col: 'a' }, { name: 'ix_b', nonUnique: 1, col: 'b' }),
      { keyColumns: ['b'] },
      /no unique index on exactly \('b'\)/,
    ],
    [
      'Key columns that are only part of a unique index',
      indexes({ name: 'PRIMARY', col: 'a' }, { name: 'PRIMARY', col: 'b' }),
      { keyColumns: ['a'] },
      /no unique index on exactly \('a'\)/,
    ],
    [
      'a unique index on a prefix of the key column',
      indexes({ name: 'uq_b', col: 'b', part: 10 }),
      { keyColumns: ['b'] },
      /no unique index on exactly \('b'\)/,
    ],
    [
      'another unique index the row could meet',
      indexes({ name: 'PRIMARY', col: 'a' }, { name: 'uq_b', col: 'b' }),
      {},
      /also has the unique index 'uq_b' on \('b'\)/,
    ],
    [
      'another unique index on an expression',
      indexes({ name: 'PRIMARY', col: 'a' }, { name: 'uq_expr', col: null }),
      {},
      /also has the unique index 'uq_expr' on \(an expression\)/,
    ],
  ])('refuses %s, before any row', async (_name, stats, over, reason) => {
    const { rec, factory } = scripted([stats, records]);
    const err = await refusal(writeMysqlDatasetRows(write(factory, upsert(over)), batchesOf(ROWS)));
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(reason);
    expect(rec.queries.some((q) => q.startsWith('INSERT'))).toBe(false);
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });

  it('a NULL key fails the copy, naming the row', async () => {
    const { rec, factory } = scripted([indexes({ name: 'uq_b', col: 'b' }), records]);
    const err = await refusal(
      writeMysqlDatasetRows(write(factory, upsert({ keyColumns: ['b'] })), batchesOf(ROWS)),
    );
    expect(err.message).toMatch(/row 2: the Upsert key column 'b' is NULL/);
    expect(rec.queries.some((q) => q.startsWith('INSERT'))).toBe(false);
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });
});

describe('writeMysqlDatasetRows — the table the write names (#1406 OR15 S4c)', () => {
  const failsWith = async (answers: Answer[], over: Partial<MysqlDatasetWrite> = {}) => {
    const { rec, factory } = scripted(answers);
    const err = await refusal(writeMysqlDatasetRows(write(factory, over), batchesOf(ROWS)));
    return { err, rec };
  };

  it('a missing table is named, and the transaction rolled back', async () => {
    const { err, rec } = await failsWith([
      {
        match: /LIMIT 0$/,
        error: Object.assign(new Error("Table 'app.t' doesn't exist"), {
          code: 'ER_NO_SUCH_TABLE',
          errno: 1146,
          sqlState: '42S02',
        }),
      },
    ]);
    expect(err.kind).toBe('permanent');
    expect(err.message).toBe("there is no table 't' in the store");
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });

  it('a view is refused by name', async () => {
    const { err } = await failsWith([
      {
        match: /FROM information_schema\.tables/,
        rows: [{ s: 'app', t: 't', type: 'VIEW', engine: null }],
      },
    ]);
    expect(err.message).toBe("'t' is a view, not a table, so it cannot be written to");
  });

  it('a table without transactions is refused, naming its engine', async () => {
    const { err } = await failsWith([
      {
        match: /FROM information_schema\.tables/,
        rows: [{ s: 'app', t: 't', type: 'BASE TABLE', engine: 'MyISAM' }],
      },
    ]);
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/'t' uses the MyISAM storage engine, which has no transactions/);
  });

  it('a generated column in the mapping is refused', async () => {
    const { err } = await failsWith([
      {
        match: /FROM information_schema\.columns/,
        rows: [
          { name: 'a', nullable: 'NO', extra: '' },
          { name: 'b', nullable: 'YES', extra: 'STORED GENERATED' },
        ],
      },
    ]);
    expect(err.message).toMatch(/'b' is a generated column/);
  });

  it('a default expression is not a generated column', async () => {
    const { rec, factory } = scripted([
      {
        match: /FROM information_schema\.columns/,
        rows: [
          { name: 'a', nullable: 'NO', extra: '' },
          { name: 'b', nullable: 'YES', extra: 'DEFAULT_GENERATED' },
        ],
      },
    ]);
    await writeMysqlDatasetRows(write(factory), batchesOf(ROWS));
    expect(rec.queries.at(-1)).toBe('COMMIT');
  });

  it('refuses a null-on-error column the store declares NOT NULL', async () => {
    const { err } = await failsWith([], { nullOnError: ['a'] });
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/'a'/);
  });

  it('lets it through when a BEFORE INSERT trigger may fill the NULL', async () => {
    const { rec, factory } = scripted([
      { match: /FROM information_schema\.triggers/, rows: [{ n: 1 }] },
    ]);
    await writeMysqlDatasetRows(write(factory, { nullOnError: ['a'] }), batchesOf(ROWS));
    expect(rec.queries.at(-1)).toBe('COMMIT');
  });

  it('a column the table lacks is refused before any row', async () => {
    const { err, rec } = await failsWith([], { columns: ['a', 'zz'] });
    expect(err.message).toMatch(/zz/);
    expect(rec.queries.some((q) => q.startsWith('INSERT'))).toBe(false);
  });
});

describe('writeMysqlDatasetRows — failures (#1406 OR15 S4c)', () => {
  const dup = Object.assign(new Error(`Duplicate entry '1' for key 'PRIMARY' (${SECRET})`), {
    code: 'ER_DUP_ENTRY',
    errno: 1062,
    sqlState: '23000',
  });

  it('a failed INSERT rolls back, scrubbed of the secret', async () => {
    const { rec, factory } = scripted([{ match: /^INSERT/, error: dup }]);
    const err = await refusal(writeMysqlDatasetRows(write(factory), batchesOf(ROWS)));
    expect(err.kind).toBe('permanent');
    expect(err.message).not.toContain(SECRET);
    expect(err.partialWritePossible).toBe(false);
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
    expect(rec.queries).not.toContain('COMMIT');
  });

  it('a lost connection mid-write is transient', async () => {
    const lost = Object.assign(new Error('Connection lost'), {
      code: 'PROTOCOL_CONNECTION_LOST',
      fatal: true,
    });
    const { factory } = scripted([{ match: /^INSERT/, error: lost }]);
    const err = await refusal(writeMysqlDatasetRows(write(factory), batchesOf(ROWS)));
    expect(err.kind).toBe('transient');
  });

  it('a rollback that fails reports rows may have landed', async () => {
    const { factory } = scripted([
      { match: /^INSERT/, error: dup },
      { match: /^ROLLBACK$/, error: new Error('gone') },
    ]);
    const err = await refusal(writeMysqlDatasetRows(write(factory), batchesOf(ROWS)));
    expect(err.partialWritePossible).toBe(true);
    expect(err.message).toMatch(/the rollback FAILED/);
  });

  it('a COMMIT whose outcome is unknown says rows may have landed', async () => {
    const lost = Object.assign(new Error('Connection lost'), {
      code: 'PROTOCOL_CONNECTION_LOST',
      fatal: true,
    });
    const { rec, factory } = scripted([{ match: /^COMMIT$/, error: lost }]);
    const err = await refusal(writeMysqlDatasetRows(write(factory), batchesOf(ROWS)));
    expect(err.kind).toBe('permanent');
    expect(err.partialWritePossible).toBe(true);
    expect(err.message).toMatch(/outcome is unknown/);
    expect(rec.queries).not.toContain('ROLLBACK');
  });

  it('an INSERT with no row count is refused, not guessed', async () => {
    const { factory } = scripted([{ match: /^INSERT/, affectedRows: undefined as never }]);
    const noCount: MysqlClientFactory = async (o) => {
      const client = await factory(o);
      return {
        ...client,
        async query(sql, t, v) {
          const r = await client.query(sql, t, v);
          return sql.startsWith('INSERT') ? { rows: [], fields: [] } : r;
        },
      };
    };
    const err = await refusal(writeMysqlDatasetRows(write(noCount), batchesOf(ROWS)));
    expect(err.message).toMatch(/did not report a row count/);
  });

  it('a cancel before a batch rolls back', async () => {
    const controller = new AbortController();
    const { rec, factory } = scripted();
    async function* cancelling() {
      yield ROWS;
      controller.abort();
      yield ROWS;
    }
    const err = await refusal(
      writeMysqlDatasetRows(write(factory, { signal: controller.signal }), cancelling()),
    );
    expect(err.kind).toBe('cancelled');
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });

  it('Verify after copy refusing rolls the copy back', async () => {
    const { rec, factory } = scripted();
    const err = await refusal(
      writeMysqlDatasetRows(
        write(factory, { verifyBeforeCommit: (n) => `wrote ${n}, expected 5` }),
        batchesOf(ROWS),
      ),
    );
    expect(err.message).toBe('wrote 2, expected 5');
    expect(rec.queries).not.toContain('COMMIT');
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });
});

describe('writeMysqlDatasetRows — Skip incompatible rows (#1406 OR15 S4c)', () => {
  const wrongValue = () =>
    Object.assign(new Error("Incorrect integer value: 'x' for column 'a' at row 2"), {
      code: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
      errno: 1366,
      sqlState: 'HY000',
    });
  const rows = [{ a: '1' }, { a: 'x' }, { a: '3' }];

  it('replays a failed statement row by row and skips only the rows the store rejects', async () => {
    const { rec, factory } = scripted([
      {
        match: /^INSERT/,
        error: (sql: string) => (sql.includes("'x'") ? wrongValue() : undefined),
        affectedRows: tuplesIn,
      },
    ]);
    const rejected: [number, string][] = [];
    const out = await writeMysqlDatasetRows(
      write(factory, { columns: ['a'], onRowRejected: (p, r) => rejected.push([p, r]) }),
      batchesOf(rows),
    );
    expect(out).toEqual({ rowsWritten: 2 });
    // Named by its code, never by the message, which quotes the value.
    expect(rejected).toEqual([[1, '1366 ER_TRUNCATED_WRONG_VALUE_FOR_FIELD']]);
    expect(rec.queries.filter((q) => q.startsWith('INSERT'))).toEqual([
      "INSERT INTO `app`.`t` (`a`) VALUES ('1'), ('x'), ('3')",
      "INSERT INTO `app`.`t` (`a`) VALUES ('1')",
      "INSERT INTO `app`.`t` (`a`) VALUES ('x')",
      "INSERT INTO `app`.`t` (`a`) VALUES ('3')",
    ]);
    expect(rec.queries.at(-1)).toBe('COMMIT');
  });

  it('a failure that is not the row data still fails the copy', async () => {
    const signal = Object.assign(new Error('nope'), {
      code: 'ER_SIGNAL_EXCEPTION',
      errno: 1644,
      sqlState: '45000',
    });
    const { rec, factory } = scripted([{ match: /^INSERT/, error: signal }]);
    const err = await refusal(
      writeMysqlDatasetRows(
        write(factory, { columns: ['a'], onRowRejected: () => {} }),
        batchesOf(rows),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(rec.queries.at(-1)).toBe('ROLLBACK');
  });
});

describe('writeMysqlDatasetRows over the real driver and the fake server (#1406 OR15 S4c)', () => {
  let fake: FakeMysql;
  beforeAll(async () => {
    fake = await startFakeMysql();
  });
  afterAll(async () => {
    await fake.close();
  });

  const live = (over: Partial<MysqlDatasetWrite>): MysqlDatasetWrite => ({
    createClient: defaultMysqlClientFactory,
    connectionConfig: {
      host: fake.host,
      port: fake.port,
      database: FAKE_MYSQL_DATABASE,
      user: FAKE_MYSQL_USER,
      sslmode: 'disable',
      writable: true,
    },
    secret: FAKE_MYSQL_PASSWORD,
    datasetKind: 'table',
    datasetConfig: { table: 'out' },
    columns: ['id', 'name'],
    nullOnError: [],
    mode: 'append' as CopyWriteMode,
    ...over,
  });

  it('lands the rows, counted by the server, and Overwrite replaces them', async () => {
    fake.put('out', {
      columns: [
        { name: 'id', type: 'LONGLONG' },
        { name: 'name', type: 'VAR_STRING' },
      ],
      rows: [],
    });
    const rows = [
      { id: 1, name: "Zoë's" },
      { id: 2, name: 'rocket 🚀' },
    ];
    expect(await writeMysqlDatasetRows(live({}), batchesOf(rows))).toEqual({ rowsWritten: 2 });
    expect(await writeMysqlDatasetRows(live({}), batchesOf(rows))).toEqual({ rowsWritten: 2 });
    expect(fake.rows('out')).toHaveLength(4);
    expect(
      await writeMysqlDatasetRows(live({ mode: 'overwrite' }), batchesOf(rows.slice(0, 1))),
    ).toEqual({ rowsWritten: 1 });
    expect(fake.rows('out')).toEqual([['1', "Zoë's"]]);
  });

  it('a rejected row rolls the whole copy back', async () => {
    fake.put('strict', {
      columns: [{ name: 'id', type: 'LONGLONG' }],
      rows: [['7']],
    });
    const err = await refusal(
      writeMysqlDatasetRows(
        live({ datasetConfig: { table: 'strict' }, columns: ['id'], mode: 'overwrite' }),
        batchesOf([{ id: '1' }, { id: 'x' }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(fake.rows('strict')).toEqual([['7']]);
  });
});
