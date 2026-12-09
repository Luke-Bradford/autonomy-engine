import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_POSTGRES_PORT,
  PARTITION_NEEDS_HOOK,
  planPostgresPartitions,
  type PostgresClient,
  type PostgresClientFactory,
} from '../postgres.js';
import type { PartitionedRead } from '../source-io.js';

/**
 * #1600 OR41 C6f-3 — Dynamic range against a live postgres. Opt-in through
 * `STUDIO_TEST_POSTGRES_HOST` like `postgres.test.ts`'s live half, whose
 * `liveSuiteMustRun` gate makes a missing service container red under CI, so
 * this file cannot quietly skip there either.
 */
const LIVE_HOST = process.env.STUDIO_TEST_POSTGRES_HOST;

describe.skipIf(LIVE_HOST === undefined)('Dynamic range against a live postgres', () => {
  const live = {
    host: LIVE_HOST ?? '',
    port: Number(process.env.STUDIO_TEST_POSTGRES_PORT ?? DEFAULT_POSTGRES_PORT),
    database: process.env.STUDIO_TEST_POSTGRES_DATABASE ?? 'postgres',
    user: process.env.STUDIO_TEST_POSTGRES_USER ?? 'postgres',
    sslmode: 'disable' as const,
    connectTimeoutMs: 5_000,
  };
  const password = process.env.STUDIO_TEST_POSTGRES_PASSWORD ?? '';
  const realClientFactory: PostgresClientFactory = (options) =>
    new pg.Client(options) as unknown as PostgresClient;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ ...live, password, ssl: false });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const TABLE = 'c6f3_orders';
  beforeAll(async () => {
    await admin(async (c) => {
      await c.query(`DROP TABLE IF EXISTS ${TABLE}, c6f3_empty, c6f3_small, c6f3_quoted`);
      await c.query(`CREATE TABLE ${TABLE} (id bigint, name text)`);
      // 1..100, three NULL ids, and two ids outside the bounds the tests author.
      await c.query(
        `INSERT INTO ${TABLE} SELECT g, 'r' || g FROM generate_series(1, 100) g
         UNION ALL SELECT NULL, 'null' || g FROM generate_series(1, 3) g
         UNION ALL VALUES (-50, 'low'), (500, 'high')`,
      );
      await c.query('CREATE TABLE c6f3_empty (id integer)');
      await c.query('CREATE TABLE c6f3_small (id smallint, name text)');
      await c.query(`INSERT INTO c6f3_small VALUES (1, 'a'), (2, 'b'), (3, 'c')`);
      await c.query('CREATE TABLE c6f3_quoted ("OrderId" integer, name text)');
      await c.query(`INSERT INTO c6f3_quoted SELECT g, 'q' || g FROM generate_series(1, 9) g`);
    });
  });
  afterAll(async () => {
    await admin((c) =>
      c.query(`DROP TABLE IF EXISTS ${TABLE}, c6f3_empty, c6f3_small, c6f3_quoted`),
    );
  });

  const read = (table: string, over: Record<string, unknown> = {}) => ({
    connectionConfig: live,
    secret: password,
    datasetKind: 'table' as const,
    datasetConfig: { table },
    createClient: realClientFactory,
    batchRows: 7,
    ...over,
  });
  async function namesOf(
    table: string,
    partition: PartitionedRead,
    over: Record<string, unknown> = {},
  ): Promise<{ partitions: number; names: string[] }> {
    const plan = await planPostgresPartitions(read(table, over), partition);
    const names: string[] = [];
    try {
      for await (const batch of plan.batches) {
        for (const row of batch) names.push(String(row['name']));
      }
    } finally {
      await plan.close();
    }
    return { partitions: plan.partitions, names: names.sort() };
  }
  const everyName = async (table: string) =>
    admin(async (c) =>
      (await c.query(`SELECT name FROM ${table}`)).rows.map((r) => String(r.name)).sort(),
    );

  it('reads every row exactly once across the ranges: the bounds are a stride, NULLs included', async () => {
    const got = await namesOf(TABLE, {
      kind: 'dynamicRange',
      column: 'id',
      lower: 1,
      upper: 100,
      degree: 4,
    });
    expect(got.partitions).toBe(4);
    expect(got.names).toEqual(await everyName(TABLE));
    expect(got.names).toHaveLength(105);
  });

  it("takes the column's lowest and highest values for bounds left empty", async () => {
    const got = await namesOf(TABLE, { kind: 'dynamicRange', column: 'id', degree: 3 });
    expect(got.partitions).toBe(3);
    expect(got.names).toEqual(await everyName(TABLE));
  });

  it('reads ONE snapshot: a row committed after planning is in no range', async () => {
    const plan = await planPostgresPartitions(read(TABLE), {
      kind: 'dynamicRange',
      column: 'id',
      degree: 3,
    });
    try {
      // The readers open their sessions on the first pull, after this commits.
      await admin((c) => c.query(`INSERT INTO ${TABLE} VALUES (42, 'late')`));
      const names: string[] = [];
      for await (const batch of plan.batches) {
        for (const row of batch) names.push(String(row['name']));
      }
      expect(names).not.toContain('late');
      expect(names).toHaveLength(105);
    } finally {
      await plan.close();
      await admin((c) => c.query(`DELETE FROM ${TABLE} WHERE name = 'late'`));
    }
  });

  it('compares bounds past a smallint column as bigint, rather than failing out of range', async () => {
    const got = await namesOf('c6f3_small', {
      kind: 'dynamicRange',
      column: 'id',
      lower: 0,
      upper: 100_000,
      degree: 2,
    });
    expect(got.names).toEqual(['a', 'b', 'c']);
  });

  it('reads an empty table as one range', async () => {
    const plan = await planPostgresPartitions(read('c6f3_empty'), {
      kind: 'dynamicRange',
      column: 'id',
      degree: 4,
    });
    const batches: unknown[] = [];
    for await (const b of plan.batches) batches.push(b);
    await plan.close();
    expect(plan.partitions).toBe(1);
    expect(batches).toEqual([]);
  });

  it('refuses a column that is not splittable, a missing column and a Query without the hook, permanently', async () => {
    await expect(
      planPostgresPartitions(read(TABLE), { kind: 'dynamicRange', column: 'name', degree: 2 }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message:
        "the partition column 'name' is text; Dynamic range splits a smallint, integer, bigint, date, time, timestamp or timestamptz column",
    });
    await expect(
      planPostgresPartitions(read(TABLE), { kind: 'dynamicRange', column: 'nope', degree: 2 }),
    ).rejects.toMatchObject({ kind: 'permanent' });
    await expect(
      planPostgresPartitions(
        read(TABLE, { datasetKind: 'query', datasetConfig: { sql: `select * from ${TABLE}` } }),
        { kind: 'dynamicRange', column: 'id', degree: 2 },
      ),
    ).rejects.toMatchObject({ kind: 'permanent', message: PARTITION_NEEDS_HOOK });
  });

  /**
   * #1865 — the sessions of ONE plan, counted by an `application_name` only its
   * client factory sets. The other live files share this database in parallel
   * workers, so a count of every session on it moves under the test.
   */
  let tagged = 0;
  function sessionTag(): {
    createClient: PostgresClientFactory;
    sessions: () => Promise<number>;
    settled: () => Promise<number>;
  } {
    tagged += 1;
    const name = `c6f3_${String(process.pid)}_${String(tagged)}`;
    const sessions = () =>
      admin(async (c) =>
        Number(
          (
            await c.query(
              `SELECT count(*) AS n FROM pg_stat_activity
               WHERE datname = current_database() AND application_name = $1`,
              [name],
            )
          ).rows[0].n,
        ),
      );
    return {
      createClient: (options) =>
        new pg.Client({ ...options, application_name: name }) as unknown as PostgresClient,
      sessions,
      // A closed backend leaves `pg_stat_activity` shortly after its socket.
      settled: async () => {
        let n = await sessions();
        for (let i = 0; i < 40 && n > 0; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          n = await sessions();
        }
        return n;
      },
    };
  }

  it('leaves no session behind when the consumer stops after one batch', async () => {
    const tag = sessionTag();
    const plan = await planPostgresPartitions(read(TABLE, { createClient: tag.createClient }), {
      kind: 'dynamicRange',
      column: 'id',
      degree: 4,
    });
    let during = 0;
    for await (const _batch of plan.batches) {
      void _batch;
      during = await tag.sessions();
      break;
    }
    await plan.close();
    expect(during).toBeGreaterThan(0);
    expect(await tag.settled()).toBe(0);
  });

  it('quotes the partition column, keeping its case, and refuses a name that is not bare', async () => {
    const got = await namesOf('c6f3_quoted', {
      kind: 'dynamicRange',
      column: 'OrderId',
      degree: 3,
    });
    expect(got.partitions).toBe(3);
    expect(got.names).toHaveLength(9);
    await expect(
      planPostgresPartitions(read('c6f3_quoted'), {
        kind: 'dynamicRange',
        column: 'Order Id',
        degree: 3,
      }),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });

  it('a cancel mid-read fails cancelled and leaves no session behind', async () => {
    const tag = sessionTag();
    const cancel = new AbortController();
    const plan = await planPostgresPartitions(
      read(TABLE, { signal: cancel.signal, createClient: tag.createClient }),
      { kind: 'dynamicRange', column: 'id', degree: 4 },
    );
    let during = 0;
    // The cancel is sent once a batch has arrived, so the read has started.
    await expect(
      (async () => {
        for await (const _batch of plan.batches) {
          void _batch;
          if (!cancel.signal.aborted) {
            during = await tag.sessions();
            cancel.abort();
          }
        }
      })(),
    ).rejects.toMatchObject({ kind: 'cancelled' });
    await plan.close();
    expect(during).toBeGreaterThan(0);
    expect(await tag.settled()).toBe(0);
  });

  // ---- C6f-3b — Physical partitions, a Query's hook, date columns, the primary key ----
  const C3B = ['c6f3b_parts', 'c6f3b_plain', 'c6f3b_dates', 'c6f3b_pk', 'c6f3b_compound'];
  beforeAll(async () => {
    await admin(async (c) => {
      await c.query(`DROP TABLE IF EXISTS ${C3B.join(', ')} CASCADE`);
      await c.query(
        `CREATE TABLE c6f3b_parts (id integer, name text) PARTITION BY RANGE (id);
         CREATE TABLE c6f3b_parts_a PARTITION OF c6f3b_parts FOR VALUES FROM (0) TO (10);
         CREATE TABLE c6f3b_parts_b PARTITION OF c6f3b_parts FOR VALUES FROM (10) TO (20);
         CREATE TABLE c6f3b_parts_c PARTITION OF c6f3b_parts FOR VALUES FROM (20) TO (30);
         INSERT INTO c6f3b_parts SELECT g, 'p' || g FROM generate_series(0, 29) g;
         CREATE TABLE c6f3b_plain (id integer, name text);
         CREATE TABLE c6f3b_dates (
           d date, t time, ts timestamp, tz timestamptz, name text);
         INSERT INTO c6f3b_dates
           SELECT DATE '2024-01-01' + g, TIME '00:00' + g * INTERVAL '1 minute',
                  TIMESTAMP '2024-01-01' + g * INTERVAL '1 day',
                  TIMESTAMPTZ '2024-01-01 00:00+00' + g * INTERVAL '1 day', 'd' || g
             FROM generate_series(0, 59) g
           UNION ALL SELECT NULL, NULL, NULL, NULL, 'null1';
         CREATE TABLE c6f3b_pk (order_id bigint PRIMARY KEY, name text);
         INSERT INTO c6f3b_pk SELECT g, 'k' || g FROM generate_series(1, 40) g;
         CREATE TABLE c6f3b_compound (a integer, b integer, name text, PRIMARY KEY (a, b));`,
      );
    });
  });
  afterAll(async () => {
    await admin((c) => c.query(`DROP TABLE IF EXISTS ${C3B.join(', ')} CASCADE`));
  });
  const namesIn = (table: string) =>
    admin(async (c) =>
      (await c.query(`SELECT name FROM ${table}`)).rows.map((r) => String(r.name)).sort(),
    );

  it('Physical partitions: one reader per partition, every row once', async () => {
    const got = await namesOf('c6f3b_parts', { kind: 'physicalPartitions', names: [] });
    expect(got.partitions).toBe(3);
    expect(got.names).toEqual(await namesIn('c6f3b_parts'));
    expect(got.names).toHaveLength(30);
  });

  it('Physical partitions: reads only the declared partitions', async () => {
    const got = await namesOf('c6f3b_parts', {
      kind: 'physicalPartitions',
      names: ['c6f3b_parts_a', 'c6f3b_parts_c'],
    });
    expect(got.partitions).toBe(2);
    expect(got.names).toEqual(
      Array.from({ length: 30 }, (_, i) => `p${String(i)}`)
        .filter((_, i) => i < 10 || i >= 20)
        .sort(),
    );
  });

  it('Physical partitions: refuses a table that is not partitioned, and a name that is not one', async () => {
    await expect(
      planPostgresPartitions(read('c6f3b_plain'), { kind: 'physicalPartitions', names: [] }),
    ).rejects.toMatchObject({ kind: 'permanent' });
    await expect(
      planPostgresPartitions(read('c6f3b_parts'), { kind: 'physicalPartitions', names: ['nope'] }),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });

  it.each(['d', 't', 'ts', 'tz'])(
    'Dynamic range on a %s column reads every row once, NULLs included',
    async (column) => {
      const got = await namesOf('c6f3b_dates', { kind: 'dynamicRange', column, degree: 4 });
      expect(got.partitions).toBeGreaterThan(1);
      expect(got.names).toEqual(await namesIn('c6f3b_dates'));
      expect(got.names).toHaveLength(61);
    },
  );

  it('Dynamic range on a date column takes authored date bounds as a stride, not a filter', async () => {
    const got = await namesOf('c6f3b_dates', {
      kind: 'dynamicRange',
      column: 'd',
      lower: '2024-01-10',
      upper: '2024-01-20',
      degree: 3,
    });
    expect(got.names).toEqual(await namesIn('c6f3b_dates'));
  });

  it('Dynamic range with no column reads the primary key', async () => {
    const got = await namesOf('c6f3b_pk', { kind: 'dynamicRange', degree: 4 });
    expect(got.partitions).toBe(4);
    expect(got.names).toEqual(await namesIn('c6f3b_pk'));
    await expect(
      planPostgresPartitions(read('c6f3b_plain'), { kind: 'dynamicRange', degree: 2 }),
    ).rejects.toMatchObject({ kind: 'permanent' });
    await expect(
      planPostgresPartitions(read('c6f3b_compound'), { kind: 'dynamicRange', degree: 2 }),
    ).rejects.toMatchObject({ kind: 'permanent' });
  });

  it('Dynamic range on a Query fills the hook per range, every row once', async () => {
    const query = {
      sql: `select id, name from ${TABLE} where name <> :skip and ?AdfDynamicRangePartitionCondition`,
      parameters: { skip: 'low' },
    };
    const got = await namesOf(
      TABLE,
      { kind: 'dynamicRange', column: 'id', lower: 1, upper: 100, degree: 4 },
      { datasetKind: 'query', datasetConfig: query },
    );
    expect(got.partitions).toBe(4);
    expect(got.names).toEqual((await everyName(TABLE)).filter((n) => n !== 'low'));
  });

  it('Dynamic range on a Query binds the column name hook as a quoted identifier', async () => {
    const got = await namesOf(
      'c6f3_quoted',
      { kind: 'dynamicRange', column: 'OrderId', degree: 3 },
      {
        datasetKind: 'query',
        datasetConfig: {
          // The query exposes the partition column itself: planning reads min/max from it.
          sql: 'select "OrderId", ?AdfRangePartitionColumnName as k, name from c6f3_quoted where ?AdfDynamicRangePartitionCondition',
        },
      },
    );
    expect(got.names).toEqual(await namesIn('c6f3_quoted'));
  });
});
