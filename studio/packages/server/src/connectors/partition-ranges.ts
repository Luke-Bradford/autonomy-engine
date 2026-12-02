/**
 * #1600 OR41 C6f-3 — Dynamic range's partitions, as ADF draws them: the span
 * from the lower to the upper bound is cut into `degree` equal ranges ("lower
 * bound 1, upper bound 80, parallel copy 4 … [1,20], [21,40], [41,60], [61,80]").
 *
 * The bounds set the STRIDE, never a filter (ADF: "to decide the partition
 * stride, not as data filter"). So the first range is open below and holds the
 * NULLs, and the last is open above: every row of the table lands in exactly
 * one range, and a bound authored inside the data loses nothing. BigInt
 * throughout, because a bigint column holds values a number cannot.
 */
export interface PartitionRange<E extends bigint | string = bigint> {
  /** Inclusive lower edge, or `null` for open below. */
  readonly from: E | null;
  /** Exclusive upper edge, or `null` for open above. */
  readonly to: E | null;
  /** Whether the range also holds the column's NULLs (the first one does). */
  readonly nulls: boolean;
}

const WHOLE: PartitionRange = { from: null, to: null, nulls: true };

/**
 * At most `degree` ranges, and no more than the span holds values, so none is
 * empty by construction. Crossed bounds (an authored lower bound above the
 * column's highest value) read whole: there is no stride to cut.
 */
export function dynamicRanges(
  lower: bigint,
  upper: bigint,
  degree: number,
): readonly PartitionRange[] {
  if (degree <= 1 || upper <= lower) return [WHOLE];
  const span = upper - lower + 1n;
  const n = BigInt(degree) < span ? BigInt(degree) : span;
  const cuts: bigint[] = [];
  for (let i = 1n; i < n; i += 1n) cuts.push(lower + (span * i) / n);
  return cuts
    .map((to, i): PartitionRange => ({ from: i === 0 ? null : cuts[i - 1]!, to, nulls: i === 0 }))
    .concat([{ from: cuts[cuts.length - 1]!, to: null, nulls: false }]);
}

/**
 * #1600 OR41 C6f-3b — the ranges of a date, time or timestamp column, cut at
 * values the SERVER computed (`cuts`, ascending and distinct, as the column's
 * text). Shaped as the integer ranges are: the first is open below and holds
 * the NULLs, the last is open above.
 */
export function rangesFromCuts(cuts: readonly string[]): readonly PartitionRange<string>[] {
  if (cuts.length === 0) return [{ from: null, to: null, nulls: true }];
  return cuts
    .map((to, i): PartitionRange<string> => ({
      from: i === 0 ? null : cuts[i - 1]!,
      to,
      nulls: i === 0,
    }))
    .concat([{ from: cuts[cuts.length - 1]!, to: null, nulls: false }]);
}

/**
 * The WHERE a range reads, or `null` for a whole read. `column` is already a
 * quoted identifier. The edges are bound, never spelled into the SQL, and cast
 * to `cast` (bigint by default, so an edge past a smallint or integer column's
 * range compares rather than raising "out of range" for the column's own type;
 * `cast` is always one of the store's own type names, never authored text).
 * `offset` is how many values the statement already binds, so a Query's own
 * parameters keep their places.
 */
export function rangePredicate(
  column: string,
  range: PartitionRange<bigint | string>,
  opts: { readonly cast?: string; readonly offset?: number } = {},
): { readonly sql: string; readonly values: readonly string[] } | null {
  if (range.from === null && range.to === null) return null;
  const cast = opts.cast ?? 'bigint';
  const at = (n: number) => `$${String((opts.offset ?? 0) + n)}::${cast}`;
  if (range.from === null) {
    return { sql: `(${column} < ${at(1)} OR ${column} IS NULL)`, values: [String(range.to)] };
  }
  if (range.to === null) return { sql: `${column} >= ${at(1)}`, values: [String(range.from)] };
  return {
    sql: `${column} >= ${at(1)} AND ${column} < ${at(2)}`,
    values: [String(range.from), String(range.to)],
  };
}

/** ADF's Query partition hooks (C6f-3b). */
const HOOKS =
  /\?Adf(DynamicRangePartitionCondition|RangePartitionColumnName|RangePartitionUpbound|RangePartitionLowbound)\b/g;

/** Whether a Query carries the one hook a partitioned read needs. */
export function hasPartitionCondition(sql: string): boolean {
  return /\?AdfDynamicRangePartitionCondition\b/.test(sql);
}

/**
 * #1600 OR41 C6f-3b — ADF's `?AdfDynamicRangePartitionCondition`,
 * `?AdfRangePartitionColumnName`, `?AdfRangePartitionUpbound` and
 * `?AdfRangePartitionLowbound`, filled in for ONE range of a Query read.
 *
 * Run on a statement whose named parameters are already positional, so each
 * value this binds is appended after the statement's own. Nothing authored is
 * ever spelled into the SQL: the column is the already-quoted identifier the
 * caller made with `quoteIdentifier`, every edge is a bound `$n::cast`, and a
 * whole-table range reads as `TRUE`. A range edge that is open takes the
 * span's lowest or highest value (`span`), so the bounds hooks always hold one.
 */
export function fillPartitionHooks(
  statement: { readonly sql: string; readonly values: readonly unknown[] },
  column: string,
  range: PartitionRange<bigint | string>,
  cast: string,
  span: { readonly lo: string | null; readonly hi: string | null },
): { readonly sql: string; readonly values: readonly unknown[] } {
  const values: unknown[] = [...statement.values];
  const bind = (v: string | null): string => {
    values.push(v);
    return `$${String(values.length)}::${cast}`;
  };
  const sql = statement.sql.replace(HOOKS, (_, hook: string) => {
    switch (hook) {
      case 'RangePartitionColumnName':
        return column;
      case 'RangePartitionLowbound':
        return bind(range.from === null ? span.lo : String(range.from));
      case 'RangePartitionUpbound':
        return bind(range.to === null ? span.hi : String(range.to));
      default: {
        const where = rangePredicate(column, range, { cast, offset: values.length });
        if (where === null) return '(TRUE)';
        values.push(...where.values);
        return `(${where.sql})`;
      }
    }
  });
  return { sql, values };
}

/**
 * #1600 OR41 C6f-3b — a Query's hooks with no range applied, for the planning
 * reads (the column's type, its lowest and highest value): the condition holds
 * for every row, the name is the column, and the edges are NULL.
 */
export function planningHooks(sql: string, column: string | null): string {
  return sql.replace(HOOKS, (_, hook: string) =>
    hook === 'RangePartitionColumnName'
      ? (column ?? 'NULL')
      : hook === 'DynamicRangePartitionCondition'
        ? '(TRUE)'
        : 'NULL',
  );
}
