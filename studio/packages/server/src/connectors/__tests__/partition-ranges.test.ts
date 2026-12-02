import { describe, expect, it } from 'vitest';
import {
  fillPartitionHooks,
  hasPartitionCondition,
  planningHooks,
  rangesFromCuts,
  rangePredicate,
  dynamicRanges,
} from '../partition-ranges.js';

/** #1600 OR41 C6f-3 — Dynamic range's stride: every value lands in exactly one range. */
describe('dynamicRanges', () => {
  const owner = (ranges: ReturnType<typeof dynamicRanges>, v: bigint | null) =>
    ranges.filter((r) =>
      v === null ? r.nulls : (r.from === null || v >= r.from) && (r.to === null || v < r.to),
    ).length;

  it("splits ADF's documented example into its four ranges", () => {
    // ADF: lower 1, upper 80, parallelCopies 4 => [1,20], [21,40], [41,60], [61,80].
    expect(dynamicRanges(1n, 80n, 4)).toEqual([
      { from: null, to: 21n, nulls: true },
      { from: 21n, to: 41n, nulls: false },
      { from: 41n, to: 61n, nulls: false },
      { from: 61n, to: null, nulls: false },
    ]);
  });

  it('is a stride, not a filter: values outside the bounds and NULL still land once', () => {
    const ranges = dynamicRanges(10n, 19n, 3);
    for (const v of [null, -5n, 9n, 10n, 13n, 16n, 19n, 20n, 10_000n]) {
      expect(owner(ranges, v)).toBe(1);
    }
  });

  it('caps the ranges at the values in the span, and reads whole at a degree of 1', () => {
    expect(dynamicRanges(5n, 6n, 8)).toHaveLength(2);
    expect(dynamicRanges(5n, 5n, 8)).toEqual([{ from: null, to: null, nulls: true }]);
    expect(dynamicRanges(1n, 100n, 1)).toEqual([{ from: null, to: null, nulls: true }]);
  });

  it('reads whole when the bounds cross, as an authored lower bound above the maximum makes them', () => {
    expect(dynamicRanges(50n, 10n, 4)).toEqual([{ from: null, to: null, nulls: true }]);
  });

  it('works past the 2^53 a number can hold', () => {
    const lo = 9_007_199_254_740_993n;
    const ranges = dynamicRanges(lo, lo + 99n, 2);
    expect(ranges[1]?.from).toBe(lo + 50n);
  });
});

describe('rangePredicate', () => {
  it('binds every bound as a bigint parameter and keeps NULLs in the first range', () => {
    const [first, middle, last] = dynamicRanges(1n, 30n, 3);
    expect(rangePredicate('"id"', first!)).toEqual({
      sql: '("id" < $1::bigint OR "id" IS NULL)',
      values: ['11'],
    });
    expect(rangePredicate('"id"', middle!)).toEqual({
      sql: '"id" >= $1::bigint AND "id" < $2::bigint',
      values: ['11', '21'],
    });
    expect(rangePredicate('"id"', last!)).toEqual({ sql: '"id" >= $1::bigint', values: ['21'] });
  });

  it('has no predicate for a whole read', () => {
    expect(rangePredicate('"id"', { from: null, to: null, nulls: true })).toBeNull();
  });
});

/** #1600 OR41 C6f-3b — date and time columns are cut at values the server computed. */
describe('rangesFromCuts', () => {
  it('opens the first range below with the NULLs and the last above, so every value lands once', () => {
    expect(rangesFromCuts(['2024-04-01', '2024-07-01'])).toEqual([
      { from: null, to: '2024-04-01', nulls: true },
      { from: '2024-04-01', to: '2024-07-01', nulls: false },
      { from: '2024-07-01', to: null, nulls: false },
    ]);
  });

  it('reads whole when there is no cut', () => {
    expect(rangesFromCuts([])).toEqual([{ from: null, to: null, nulls: true }]);
  });

  it('binds the edges as text cast to the column type, offset past the values already bound', () => {
    const [first, middle, last] = rangesFromCuts(['a', 'b']);
    const opts = { cast: 'timestamptz', offset: 2 };
    expect(rangePredicate('"t"', first!, opts)).toEqual({
      sql: '("t" < $3::timestamptz OR "t" IS NULL)',
      values: ['a'],
    });
    expect(rangePredicate('"t"', middle!, opts)).toEqual({
      sql: '"t" >= $3::timestamptz AND "t" < $4::timestamptz',
      values: ['a', 'b'],
    });
    expect(rangePredicate('"t"', last!, opts)).toEqual({
      sql: '"t" >= $3::timestamptz',
      values: ['b'],
    });
  });
});

/** #1600 OR41 C6f-3b — ADF's Query partition hook, as bound values and a quoted name (§8). */
describe('fillPartitionHooks', () => {
  const [first, middle] = dynamicRanges(1n, 30n, 3);
  const span = { lo: '1', hi: '30' };

  it('finds the condition hook', () => {
    expect(hasPartitionCondition('select * from t where ?AdfDynamicRangePartitionCondition')).toBe(
      true,
    );
    expect(hasPartitionCondition('select * from t')).toBe(false);
    expect(hasPartitionCondition('select * from t where ?AdfRangePartitionUpbound > 1')).toBe(
      false,
    );
  });

  it("replaces the condition with a predicate of bound values, after the statement's own", () => {
    const got = fillPartitionHooks(
      { sql: 'select * from t where a = $1 and ?AdfDynamicRangePartitionCondition', values: ['x'] },
      '"id"',
      middle!,
      'bigint',
      span,
    );
    expect(got).toEqual({
      sql: 'select * from t where a = $1 and ("id" >= $2::bigint AND "id" < $3::bigint)',
      values: ['x', '11', '21'],
    });
  });

  it('puts the quoted column name, and the edges as bound values, where the other hooks stand', () => {
    const got = fillPartitionHooks(
      {
        sql: 'select ?AdfRangePartitionColumnName c from t where ?AdfRangePartitionColumnName between ?AdfRangePartitionLowbound and ?AdfRangePartitionUpbound',
        values: [],
      },
      '"Order Id"',
      middle!,
      'bigint',
      span,
    );
    expect(got).toEqual({
      sql: 'select "Order Id" c from t where "Order Id" between $1::bigint and $2::bigint',
      values: ['11', '21'],
    });
  });

  it("gives an open edge the span's lowest or highest value, and reads a whole range as TRUE", () => {
    const lowest = fillPartitionHooks(
      { sql: '?AdfRangePartitionLowbound ?AdfDynamicRangePartitionCondition', values: [] },
      '"id"',
      first!,
      'bigint',
      span,
    );
    expect(lowest.values).toEqual(['1', '11']);
    const whole = fillPartitionHooks(
      { sql: 'where ?AdfDynamicRangePartitionCondition', values: [] },
      '"id"',
      { from: null, to: null, nulls: true },
      'bigint',
      span,
    );
    expect(whole).toEqual({ sql: 'where (TRUE)', values: [] });
  });

  it('never spells a value into the SQL', () => {
    const got = fillPartitionHooks(
      { sql: 'where ?AdfDynamicRangePartitionCondition', values: [] },
      '"id"',
      rangesFromCuts(["2024-01-01'; drop table t; --"])[1]!,
      'date',
      { lo: null, hi: null },
    );
    expect(got.sql).toBe('where ("id" >= $1::date)');
    expect(got.values).toEqual(["2024-01-01'; drop table t; --"]);
  });
});

describe('planningHooks', () => {
  it('makes every hook inert, for a read that has no range yet', () => {
    expect(
      planningHooks(
        'select ?AdfRangePartitionColumnName from t where ?AdfDynamicRangePartitionCondition and x > ?AdfRangePartitionLowbound',
        '"id"',
      ),
    ).toBe('select "id" from t where (TRUE) and x > NULL');
    expect(planningHooks('select ?AdfRangePartitionColumnName', null)).toBe('select NULL');
    expect(planningHooks('select 1', '"id"')).toBe('select 1');
  });
});
