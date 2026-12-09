import { describe, expect, it } from 'vitest';
import {
  PARTITION_NEEDS_HOOK,
  PARTITION_NEEDS_TABLE,
  planPostgresPartitions,
  type PostgresClient,
  type PostgresClientFactory,
} from '../postgres.js';
import type { PartitionedRead } from '../source-io.js';

/**
 * #1600 OR41 C6f-3b — what a partitioned read ASKS the server, with a scripted
 * client in place of one: which sessions open, what each reader declares and
 * with which bound values. The rows themselves are the live suite's
 * (`postgres-partitions.test.ts`, which needs a server).
 */
interface Seen {
  readonly session: number;
  readonly sql: string;
  readonly values: readonly unknown[] | undefined;
}

type Answers = (sql: string, values: readonly unknown[] | undefined) => unknown[];

function scripted(answers: Answers) {
  const seen: Seen[] = [];
  let opened = 0;
  const createClient: PostgresClientFactory = () => {
    opened += 1;
    const session = opened;
    const query = (sql: string | { text: string }, values?: readonly unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text;
      seen.push({ session, sql: text, values });
      return Promise.resolve({
        rows: answers(text, values) as Record<string, unknown>[],
        fields: [],
      });
    };
    const client = {
      connect: () => Promise.resolve(),
      query,
      end: () => Promise.resolve(),
      on: () => undefined,
    } as unknown as PostgresClient;
    return client;
  };
  return { createClient, seen, sessions: () => opened };
}

const conn = {
  host: 'h',
  port: 5432,
  database: 'd',
  user: 'u',
  sslmode: 'disable' as const,
  connectTimeoutMs: 5_000,
};
const readOf = (
  createClient: PostgresClientFactory,
  over: Record<string, unknown> = {},
): Parameters<typeof planPostgresPartitions>[0] =>
  ({
    connectionConfig: conn,
    secret: 'pw',
    datasetKind: 'table',
    datasetConfig: { schema: 'public', table: 'orders' },
    createClient,
    ...over,
  }) as Parameters<typeof planPostgresPartitions>[0];

const drain = async (plan: Awaited<ReturnType<typeof planPostgresPartitions>>) => {
  for await (const batch of plan.batches) void batch;
};
const declared = (seen: readonly Seen[]) =>
  seen.filter((s) => s.sql.startsWith('DECLARE')).sort((a, b) => a.session - b.session);

const base = (sql: string): unknown[] | undefined => {
  if (sql.includes('pg_export_snapshot')) return [{ id: '00000003-0000001B-1' }];
  if (sql.startsWith('DECLARE') || sql.startsWith('BEGIN') || sql.startsWith('SET ')) return [];
  if (sql.startsWith('FETCH') || sql === 'ROLLBACK') return [];
  return undefined;
};

describe('Physical partitions (C6f-3b)', () => {
  const partitions = [
    { schema: 'public', name: 'orders_2023' },
    { schema: 'public', name: 'orders_2024' },
    { schema: 'archive', name: 'orders_old' },
  ];
  const answers =
    (relkind: string) =>
    (sql: string): unknown[] =>
      base(sql) ??
      (sql.includes('relkind')
        ? [{ kind: relkind }]
        : sql.includes('pg_inherits')
          ? partitions
          : []);

  it('opens one reader per partition, each on the shared snapshot, and the coordinator beside them', async () => {
    const db = scripted(answers('p'));
    const plan = await planPostgresPartitions(readOf(db.createClient), {
      kind: 'physicalPartitions',
      names: [],
    });
    await drain(plan);
    expect(plan.partitions).toBe(3);
    expect(db.sessions()).toBe(4);
    expect(declared(db.seen).map((s) => s.sql.split('FOR ')[1])).toEqual([
      'SELECT * FROM "public"."orders_2023"',
      'SELECT * FROM "public"."orders_2024"',
      'SELECT * FROM "archive"."orders_old"',
    ]);
    const imports = db.seen.filter((s) => s.sql.startsWith('SET TRANSACTION SNAPSHOT'));
    expect(imports).toHaveLength(3);
    expect(imports.every((s) => s.sql === "SET TRANSACTION SNAPSHOT '00000003-0000001B-1'")).toBe(
      true,
    );
  });

  it('reads only the declared partitions, by name or schema-qualified name, once each', async () => {
    const db = scripted(answers('p'));
    const plan = await planPostgresPartitions(readOf(db.createClient), {
      kind: 'physicalPartitions',
      names: ['orders_2024', 'archive.orders_old', 'orders_2024'],
    });
    await drain(plan);
    expect(plan.partitions).toBe(2);
    expect(declared(db.seen).map((s) => s.sql.split('FOR ')[1])).toEqual([
      'SELECT * FROM "public"."orders_2024"',
      'SELECT * FROM "archive"."orders_old"',
    ]);
  });

  it('refuses a name that is not a partition, and a table that is not partitioned, before any reader', async () => {
    const db = scripted(answers('p'));
    await expect(
      planPostgresPartitions(readOf(db.createClient), {
        kind: 'physicalPartitions',
        names: ['orders_2099'],
      }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining(
        '\'orders_2099\' is not a partition of "public"."orders"; its partitions are public.orders_2023',
      ),
    });
    expect(declared(db.seen)).toEqual([]);
    const plain = scripted(answers('r'));
    await expect(
      planPostgresPartitions(readOf(plain.createClient), { kind: 'physicalPartitions', names: [] }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('is not a partitioned table'),
    });
  });

  it('refuses a Query source, which has no partitions', async () => {
    const db = scripted(answers('p'));
    await expect(
      planPostgresPartitions(
        readOf(db.createClient, { datasetKind: 'query', datasetConfig: { sql: 'select 1' } }),
        { kind: 'physicalPartitions', names: [] },
      ),
    ).rejects.toMatchObject({ kind: 'permanent', message: PARTITION_NEEDS_TABLE });
    expect(db.sessions()).toBe(0);
  });
});

describe('Dynamic range on a Query (C6f-3b)', () => {
  const query = {
    sql: 'select * from orders where region = :region and ?AdfDynamicRangePartitionCondition',
    parameters: { region: 'eu' },
  };
  const answers = (sql: string): unknown[] =>
    base(sql) ??
    (sql.includes('pg_typeof')
      ? [{ type: 'integer' }]
      : sql.includes('min(')
        ? [{ lo: '1', hi: '30' }]
        : []);

  it("binds each range as values after the Query's own, and quotes the column", async () => {
    const db = scripted(answers);
    const plan = await planPostgresPartitions(
      readOf(db.createClient, { datasetKind: 'query', datasetConfig: query }),
      { kind: 'dynamicRange', column: 'OrderId', degree: 3 },
    );
    await drain(plan);
    expect(plan.partitions).toBe(3);
    const reads = declared(db.seen);
    expect(reads.map((s) => s.sql.split('FOR ')[1])).toEqual([
      'select * from orders where region = $1 and (("OrderId" < $2::bigint OR "OrderId" IS NULL))',
      'select * from orders where region = $1 and ("OrderId" >= $2::bigint AND "OrderId" < $3::bigint)',
      'select * from orders where region = $1 and ("OrderId" >= $2::bigint)',
    ]);
    expect(reads.map((s) => s.values)).toEqual([
      ['eu', '11'],
      ['eu', '11', '21'],
      ['eu', '21'],
    ]);
    // The planning reads see the Query with the condition inert, never the hook text.
    const planning = db.seen.filter((s) => s.sql.includes('pg_typeof') || s.sql.includes('min('));
    expect(planning).toHaveLength(2);
    for (const s of planning) {
      expect(s.sql).not.toContain('?Adf');
      expect(s.sql).toContain('(TRUE)');
      expect(s.values).toEqual(['eu']);
    }
  });

  it('refuses a Query without the condition hook, and one with no column', async () => {
    const db = scripted(answers);
    await expect(
      planPostgresPartitions(
        readOf(db.createClient, { datasetKind: 'query', datasetConfig: { sql: 'select 1' } }),
        { kind: 'dynamicRange', column: 'id', degree: 2 },
      ),
    ).rejects.toMatchObject({ kind: 'permanent', message: PARTITION_NEEDS_HOOK });
    await expect(
      planPostgresPartitions(
        readOf(db.createClient, { datasetKind: 'query', datasetConfig: query }),
        {
          kind: 'dynamicRange',
          degree: 2,
        },
      ),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('needs a partition column'),
    });
  });

  it('refuses a column name that cannot be quoted, rather than splicing it', async () => {
    const db = scripted(answers);
    await expect(
      planPostgresPartitions(
        readOf(db.createClient, { datasetKind: 'query', datasetConfig: query }),
        {
          kind: 'dynamicRange',
          column: 'id" or 1=1 --',
          degree: 2,
        },
      ),
    ).rejects.toMatchObject({ kind: 'permanent' });
    expect(declared(db.seen)).toEqual([]);
  });
});

describe('Dynamic range on a date, time or timestamp column, and the primary key (C6f-3b)', () => {
  const run = async (
    type: string,
    partition: PartitionedRead,
    over: { pk?: string[]; range?: [string, string] } = {},
  ) => {
    const db = scripted(
      (sql: string): unknown[] =>
        base(sql) ??
        (sql.includes('pg_typeof')
          ? [{ type }]
          : sql.includes('indisprimary')
            ? (over.pk ?? ['id']).map((name) => ({ name }))
            : sql.includes('min(')
              ? [
                  {
                    lo: (over.range ?? ['2024-01-01', '2024-12-31'])[0],
                    hi: (over.range ?? ['2024-01-01', '2024-12-31'])[1],
                  },
                ]
              : sql.includes('generate_series')
                ? [{ cut: '2024-05-01' }, { cut: '2024-09-01' }]
                : []),
    );
    const plan = await planPostgresPartitions(readOf(db.createClient), partition);
    await drain(plan);
    return { db, plan };
  };

  it.each([
    ['date', 'date'],
    ['time without time zone', 'time'],
    ['timestamp without time zone', 'timestamp'],
    ['timestamp with time zone', 'timestamptz'],
  ])('cuts a %s column at server-computed values, bound as %s', async (type, cast) => {
    const { db, plan } = await run(type, { kind: 'dynamicRange', column: 'created', degree: 3 });
    expect(plan.partitions).toBe(3);
    const cuts = db.seen.find((s) => s.sql.includes('generate_series'))!;
    expect(cuts.sql).toContain(`$1::${cast}`);
    expect(cuts.values).toEqual(['2024-01-01', '2024-12-31', 3]);
    expect(declared(db.seen).map((s) => [s.sql.split('FOR ')[1], s.values])).toEqual([
      [
        `SELECT * FROM "public"."orders" WHERE ("created" < $1::${cast} OR "created" IS NULL)`,
        ['2024-05-01'],
      ],
      [
        `SELECT * FROM "public"."orders" WHERE "created" >= $1::${cast} AND "created" < $2::${cast}`,
        ['2024-05-01', '2024-09-01'],
      ],
      [`SELECT * FROM "public"."orders" WHERE "created" >= $1::${cast}`, ['2024-09-01']],
    ]);
  });

  it('takes date bounds as authored, and reads min and max only for an empty one', async () => {
    const { db } = await run('date', {
      kind: 'dynamicRange',
      column: 'created',
      lower: '2024-01-01',
      upper: '2024-12-31',
      degree: 3,
    });
    expect(db.seen.some((s) => s.sql.includes('min('))).toBe(false);
  });

  it('refuses a number bound on a date column and a text bound on an integer column', async () => {
    await expect(
      run('date', { kind: 'dynamicRange', column: 'created', lower: 5, degree: 2 }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('give it as a date'),
    });
    await expect(
      run('integer', { kind: 'dynamicRange', column: 'id', upper: 'abc', degree: 2 }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('not a whole number'),
    });
  });

  it('uses the primary key when no column is named', async () => {
    const { db } = await run(
      'integer',
      { kind: 'dynamicRange', degree: 2 },
      { pk: ['order_id'], range: ['1', '10'] },
    );
    expect(declared(db.seen).map((s) => s.sql.split('FOR ')[1])).toEqual([
      'SELECT * FROM "public"."orders" WHERE ("order_id" < $1::bigint OR "order_id" IS NULL)',
      'SELECT * FROM "public"."orders" WHERE "order_id" >= $1::bigint',
    ]);
  });

  it('refuses a table with no primary key, or a composite one, naming what to set', async () => {
    await expect(
      run('integer', { kind: 'dynamicRange', degree: 2 }, { pk: [] }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('has no primary key'),
    });
    await expect(
      run('integer', { kind: 'dynamicRange', degree: 2 }, { pk: ['a', 'b'] }),
    ).rejects.toMatchObject({
      kind: 'permanent',
      message: expect.stringContaining('has 2 columns (a, b)'),
    });
  });
});
