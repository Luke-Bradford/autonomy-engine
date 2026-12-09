import { linkSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetIoError,
  readSqliteDatasetBatches,
  writeSqliteDatasetRows,
  type SinkValue,
  type SqliteWriteMode,
} from '../sqlite.js';
import { classifySinkFailure } from '../error-kind.js';
import { cleanupTempRoots, rowsOf, seedSink, tempRoot, writableConfig } from './sqlite-fixtures.js';

/**
 * #1125 M5 slice 2 — the `sqlite` SINK.
 *
 * Every test runs against a REAL database file. The properties under test are
 * properties of `better-sqlite3` interacting with the filesystem and with SQLite's
 * locking and transaction machinery — what binds, what a rollback restores, what
 * `pragma_table_info` says about a view — and a mock would assert only that this
 * file's own assumptions are self-consistent.
 *
 * On the two suites that look like duplicates of the reader's: the confinement
 * and identifier tests here are NOT re-assertions of `resolveWithinRoots` and
 * `quoteIdentifier` (which `confine.test.ts` and `sqlite.test.ts` own). They are
 * DISPATCH proofs — that the write path actually routes through those guards
 * rather than reaching the store around them. Mutation-proved as such: deleting
 * the `confineStorePath` call from the write path turns the confinement test red
 * while `confine.test.ts` stays green.
 */

afterEach(cleanupTempRoots);

async function* one(
  rows: Record<string, SinkValue>[],
): AsyncIterable<readonly Record<string, SinkValue>[]> {
  yield rows;
}

async function failure(promise: Promise<unknown>): Promise<DatasetIoError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DatasetIoError);
  return err as DatasetIoError;
}

describe('the `writable` gate', () => {
  it('REFUSES a store whose config omits `writable` — absent withholds the permission', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: { roots: [root], path },
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/writable/);
    expect(rowsOf(path)).toHaveLength(0);
  });

  it('REFUSES `writable: false` explicitly, BEFORE opening the store', async () => {
    const root = tempRoot();
    // The same discriminator the abort test uses: a path with no database at
    // it. If the gate runs first the answer names `writable`; if the copy opens
    // first, the answer is "cannot open the sqlite database". Without this the
    // test's own name was an unproven claim.
    const path = join(root, 'never-created.db');
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: { roots: [root], path, writable: false },
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/writable/);
    expect(err.partialWritePossible).toBe(false);
  });

  it('ACCEPTS `writable: true`', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id', 'name'],
        mode: 'append',
      },
      one([{ id: 1, name: 'a' }]),
    );
    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path)).toEqual([
      { id: 1, name: 'a', flag: null, big: null, payload: null, note: null },
    ]);
  });
});

describe('what may be a sink at all', () => {
  it('REFUSES a `query` dataset — a SELECT has no insert target', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'query',
          datasetConfig: { sql: 'SELECT 1' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    // Specifically the "no insert target" refusal. Drop it and `query` falls to
    // the not-yet-implemented arm, whose message also says "query".
    expect(err.message).toMatch(/has no insert target/);
  });

  it('REFUSES a dataset kind with no writer yet', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'delimited',
          datasetConfig: { path: 'x.csv' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    // Without this arm, `delimited` reaches `tableDatasetConfigSchema` and is
    // refused as an invalid table config — permanent either way, but for a
    // reason that would mislead whoever reads the run log.
    expect(err.message).toMatch(/no sink writer exists for the 'delimited'/);
  });

  it('REFUSES a table name that is not a bare identifier', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink"; DROP TABLE sink; --' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    // NOT a dispatch proof for `quoteIdentifier`, and the earlier label saying so
    // was wrong — verified by mutation: replace both `quoteIdentifier` calls with
    // naive interpolation and this test still passes. The refusal comes earlier,
    // from `tableDatasetConfigSchema`'s own `sqlIdentifier` check inside
    // `sinkTargetFor`, so the string never reaches a statement at all. That is
    // the better place for it; the test simply pins that gate, not the quoting.
    // The genuinely live `quoteIdentifier` call is for COLUMN names, which come
    // from the store rather than from a validated schema — covered below.
    expect(err.message).toMatch(/^invalid table dataset config: [^\n]+$/);
    expect(rowsOf(path)).toHaveLength(0);
  });

  it('REFUSES a path outside `roots` (dispatch proof for confineStorePath)', async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const path = seedSink(outside);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: { roots: [root], path, writable: true },
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(rowsOf(path)).toHaveLength(0);
  });
});

describe('the pre-flight, before the first row moves (§7, sink half)', () => {
  it('REFUSES a table that does not exist, naming it', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'nope' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    // The wording, not just the name: without the existence check the copy
    // fails anyway (reading `.type` off `undefined`), and that message quotes
    // the table name too.
    expect(err.message).toMatch(/there is no table 'nope' in the store/);
  });

  it('REFUSES a VIEW — `pragma_table_info` reports its columns, so an empty-columns check would pass', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const db = new Database(path);
    db.exec('CREATE VIEW v AS SELECT id, name FROM sink');
    db.close();

    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'v' },
          columns: ['id'],
          mode: 'overwrite',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    // The PRE-FLIGHT wording specifically. Without the `sqlite_master` type
    // check the copy still fails — but from `DELETE FROM v` INSIDE the
    // transaction, reporting "cannot modify v because it is a view". Matching
    // only /view/i would pass on that, certifying the gate while the gate is
    // gone.
    expect(err.message).toMatch(/'v' is a view, not a table/);
  });

  it('ACCEPTS a table named in a different CASE — SQLite resolves table names case-insensitively too', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'SINK' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 3 }]),
    );
    // `sqlite_master.name` compares BINARY, so an exact-match lookup refuses
    // this — while `INSERT INTO "SINK"` would have succeeded. The columns were
    // given case-insensitive treatment from the start; the table was not, and
    // that asymmetry is what this pins.
    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path, 'SELECT id FROM sink')).toEqual([{ id: 3 }]);
  });

  it('REPORTS a missing column AND a duplicate together, not whichever came first', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'ID', 'nosuchcolumn'],
          mode: 'append',
        },
        one([{ id: 1, ID: 2, nosuchcolumn: 3 }]),
      ),
    );
    expect(err.message).toMatch(/nosuchcolumn/);
    expect(err.message).toMatch(/both resolve to the sink column 'id'/);
  });

  it('REFUSES a mapped column absent from the sink, naming it', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'nosuchcolumn'],
          mode: 'append',
        },
        one([{ id: 1, nosuchcolumn: 'x' }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/nosuchcolumn/);
  });

  it('ACCEPTS a mapped column that differs only in CASE — SQLite matches names case-insensitively', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['ID', 'NaMe'],
        mode: 'append',
      },
      one([{ ID: 7, NaMe: 'cased' }]),
    );
    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path, 'SELECT id, name FROM sink')).toEqual([{ id: 7, name: 'cased' }]);
  });

  it('folds identifiers the way SQLITE does — ASCII only, so KELVIN SIGN is a different column', async () => {
    /* #1151 — the sink resolved names with `toLowerCase()` while the source-side
       gate and the pump use `nocaseFold`, which folds ASCII `A-Z` ONLY. That is
       not a style difference: SQLite's `NOCASE` collation is ASCII-only, so
       `\u212A` (KELVIN SIGN) and `k` are DIFFERENT identifiers to SQLite, while
       JavaScript's `toLowerCase()` folds one onto the other.

       `toLowerCase()` therefore made the sink CLAIM a store column SQLite would
       never have matched — the two halves of one copy disagreeing about whether
       two names are the same column. The honest answer is to refuse: the mapping
       names a column this table does not have.

       Needs its own table, because the shared fixture has no column containing a
       literal `k` — and without one both folds agree and the test proves
       nothing. That is how the first version of this test passed against the
       unfixed code. */
    const root = tempRoot();
    const path = seedSink(root);
    const db = new Database(path);
    db.exec('CREATE TABLE kt (sku TEXT)');
    db.close();

    await expect(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'kt' },
          // `s\u212Au` folds to `sku` under toLowerCase, and to itself under
          // SQLite's ASCII-only NOCASE. Only the latter is what the store does.
          columns: ['s\u212Au'],
          mode: 'append',
        },
        one([{ 's\u212Au': 'kelvin' }]),
      ),
    ).rejects.toThrow(/sku|s\u212Au|column/i);
  });

  it('REFUSES two mapped columns that resolve to ONE sink column — silent last-wins otherwise', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'ID'],
          mode: 'append',
        },
        one([{ id: 1, ID: 2 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/id/i);
  });

  it('COPIES INTO a store column that is not a bare identifier — #1127', async () => {
    // The relaxation, and its argument. §8 refuses a name that only a quoting
    // rule makes safe BECAUSE such a name reaches SQL from operator-authored
    // config and cannot be bound as a parameter. A column name does not: it is
    // read back out of `pragma_table_info` on the already-confined file, so it
    // is the schema's own content. Refusing it made an ordinary table with a
    // column called `first name` — or any CSV header with a space in it —
    // impossible to copy into, against the any-to-any intent of #993.
    const root = tempRoot();
    const path = seedSink(root);
    const db = new Database(path);
    db.exec('CREATE TABLE spaced (id INTEGER, "my col" TEXT, "total (£)" TEXT)');
    db.close();

    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'spaced' },
        columns: ['id', 'my col', 'total (£)'],
        mode: 'append',
      },
      one([{ id: 1, 'my col': 'x', 'total (£)': '9.99' }]),
    );

    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path, 'SELECT * FROM spaced')).toEqual([
      { id: 1, 'my col': 'x', 'total (£)': '9.99' },
    ]);
  });

  it('QUOTES a store column containing a double quote, rather than breaking out of it', async () => {
    // The one arm doubling exists for, and it was unreachable while the shape
    // check ran first (`quoteIdentifier`'s own docstring said so). A column
    // named `a"b` must land in `a"b`, not split the identifier — the property
    // that makes quoting sufficient where refusing was the alternative.
    const root = tempRoot();
    const path = seedSink(root);
    const db = new Database(path);
    db.exec('CREATE TABLE quoted (id INTEGER, "a""b" TEXT)');
    db.close();

    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'quoted' },
        columns: ['id', 'a"b'],
        mode: 'append',
      },
      one([{ id: 1, 'a"b': 'landed' }]),
    );

    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path, 'SELECT * FROM quoted')).toEqual([{ id: 1, 'a"b': 'landed' }]);
  });

  it('still REFUSES a mapped column the store does not have — the relaxation adds no name', async () => {
    // What keeps #1127 safe: an authored `sink` name never reaches SQL as
    // written. `resolveSinkColumns` resolves it onto the store's own spelling or
    // refuses the mapping, so the set of names that can reach the statement is
    // exactly the set the store already has. A relaxed QUOTING rule cannot widen
    // that set.
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'nope"); drop table sink; --'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/the sink has no column named/);
    // The table is still there, which is the point of the assertion above.
    expect(rowsOf(path)).toHaveLength(0);
  });

  it('still REFUSES a TABLE/SCHEMA name that is not a bare identifier — config text, not store content', async () => {
    // The half of §8 that does NOT relax, and the hazard #1127 had to avoid:
    // carrying the column relaxation across to the names that DO come from a
    // dataset's operator-authored `config`.
    //
    // Which layer refuses it is worth naming rather than assuming. It is
    // `parseTableTarget`'s config parse, one step before `quoteIdentifier` —
    // measured, by the message this asserts. So `quoteIdentifier` at the
    // qualified-name site is defence in depth rather than the live arm, exactly
    // as the comment on the confinement test above says of its own. The
    // property under test is the REFUSAL, which is what a reader of #1127 needs
    // to know still holds.
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { schema: 'not an identifier', table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/^invalid table dataset config: [^\n]+$/);
    expect(err.message).toMatch(/schema/);
  });

  it('REFUSES an empty column list rather than building a valueless INSERT', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: [],
          mode: 'append',
        },
        one([{}]),
      ),
    );
    // The refusal, not the SQL syntax error a valueless INSERT would raise
    // later — both are permanent, and only one of them is this guard.
    expect(err.message).toMatch(/at least one mapped column/);
  });
});

/** A sink store built from one DDL string (plus an optional trigger). */
function storeWith(root: string, ddl: string, extra = ''): string {
  const path = join(root, 'nn.db');
  const db = new Database(path);
  db.exec(ddl + extra);
  db.close();
  return path;
}

describe("the store's own NOT NULL, for an onError:'null' row (#1162)", () => {
  /** A store holding ONE table built from `ddl`, and whatever else `extra` adds. */
  function writeInto(
    root: string,
    path: string,
    columns: string[],
    nullOnError: string[],
    rows: Record<string, SinkValue>[],
    mode: SqliteWriteMode = 'append',
  ) {
    return writeSqliteDatasetRows(
      {
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns,
        nullOnError,
        mode,
      },
      one(rows),
    );
  }

  it('REFUSES before the first row moves — an overwrite leaves the existing rows alone', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER, note TEXT NOT NULL);',
      "INSERT INTO sink VALUES (1, 'kept');",
    );
    const err = await failure(
      writeInto(root, path, ['id', 'note'], ['note'], [{ id: 2, note: 'x' }], 'overwrite'),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(
      /sink column 'note' sets onError:'null', but the sink table in the store is NOT NULL/,
    );
    // Refused ahead of the overwrite's DELETE, so nothing moved at all.
    expect(rowsOf(path)).toEqual([{ id: 1, note: 'kept' }]);
  });

  it('REFUSES an ordinary INTEGER column declared NOT NULL — only a rowid alias is exempt', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'CREATE TABLE sink (id INTEGER NOT NULL, note TEXT);');
    const err = await failure(writeInto(root, path, ['id'], ['id'], [{ id: 1 }]));
    expect(err.message).toMatch(/sink column 'id'/);
  });

  it('REFUSES a member of a COMPOSITE INTEGER primary key — it is not a rowid alias', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER NOT NULL, k INTEGER, note TEXT, PRIMARY KEY (id, k));',
    );
    const err = await failure(writeInto(root, path, ['id', 'k'], ['id'], [{ id: 1, k: 1 }]));
    expect(err.message).toMatch(/sink column 'id'/);
  });

  it('REFUSES a mapped name that differs from the store only in case', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'CREATE TABLE sink (id INTEGER, note TEXT NOT NULL);');
    const err = await failure(writeInto(root, path, ['NOTE'], ['NOTE'], [{ NOTE: 'x' }]));
    expect(err.message).toMatch(/sink column 'NOTE'/);
  });

  it('ADMITS a NOT NULL column whose row does not set onError:null', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'CREATE TABLE sink (id INTEGER, note TEXT NOT NULL);');
    await expect(writeInto(root, path, ['note'], [], [{ note: 'x' }])).resolves.toEqual({
      rowsWritten: 1,
    });
  });

  it('ADMITS a nullable store column', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'CREATE TABLE sink (id INTEGER, note TEXT);');
    await expect(writeInto(root, path, ['note'], ['note'], [{ note: null }])).resolves.toEqual({
      rowsWritten: 1,
    });
  });

  /* The three below each report `notnull = 1` from `pragma_table_info` and yet
     ACCEPT an explicit NULL — measured, better-sqlite3. Refusing them would be
     the over-refusal §7 forbids: work that would have succeeded. Each hands the
     store a real NULL and asserts what the store did with it, rather than just
     that it did not raise. */
  it('ADMITS an INTEGER PRIMARY KEY NOT NULL — a rowid alias assigns a value for NULL', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'CREATE TABLE sink (id INTEGER PRIMARY KEY NOT NULL, note TEXT);');
    await expect(writeInto(root, path, ['id'], ['id'], [{ id: null }])).resolves.toEqual({
      rowsWritten: 1,
    });
  });

  it('ADMITS NOT NULL ON CONFLICT REPLACE — the store substitutes the default', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER, note TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 7);',
    );
    await expect(writeInto(root, path, ['note'], ['note'], [{ note: null }])).resolves.toEqual({
      rowsWritten: 1,
    });
    expect(rowsOf(path)).toEqual([{ id: null, note: '7' }]);
  });

  it('ADMITS a table with a trigger — a BEFORE INSERT trigger can dispose of the NULL', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER, note TEXT NOT NULL);',
      'CREATE TRIGGER t BEFORE INSERT ON sink WHEN new.note IS NULL BEGIN SELECT raise(ignore); END;',
    );
    await expect(
      writeInto(root, path, ['id', 'note'], ['note'], [{ id: 1, note: null }]),
    ).resolves.toEqual({ rowsWritten: 0 });
    // `raise(ignore)` discarded the row: the store accepted the NULL by dropping
    // it, and #1270 — the count says so rather than claiming a row it never kept.
    expect(rowsOf(path)).toEqual([]);
  });
});

describe('rowsWritten is what the store KEPT, not what was sent (#1270)', () => {
  // Measured (better-sqlite3): `RunResult.changes` is 0 for a row a BEFORE
  // trigger `raise(ignore)`s or an `ON CONFLICT IGNORE` clause skips, and is NOT
  // inflated by the rows an AFTER trigger writes elsewhere.
  async function copyCounting(path: string, root: string, rows: Record<string, SinkValue>[]) {
    const ticks: number[] = [];
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id', 'note'],
        mode: 'append',
        onBatch: (n) => ticks.push(n),
      },
      one(rows),
    );
    return { result, ticks };
  }

  it('does not count rows an ON CONFLICT IGNORE clause skipped', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER PRIMARY KEY ON CONFLICT IGNORE, note TEXT NOT NULL ON CONFLICT IGNORE);',
    );
    const { result, ticks } = await copyCounting(path, root, [
      { id: 1, note: 'kept' },
      { id: 1, note: 'duplicate key' },
      { id: 2, note: null },
      { id: 3, note: 'kept' },
    ]);
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
    expect(result).toEqual({ rowsWritten: 2 });
    // The running total the pump ticks from is the same honest count.
    expect(ticks).toEqual([2]);
  });

  it('does not count the rows an AFTER trigger writes into another table', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'CREATE TABLE sink (id INTEGER, note TEXT); CREATE TABLE audit (id INTEGER);',
      'CREATE TRIGGER a AFTER INSERT ON sink BEGIN INSERT INTO audit VALUES (new.id); INSERT INTO audit VALUES (new.id); END;',
    );
    const { result } = await copyCounting(path, root, [{ id: 1, note: 'x' }]);
    expect(result).toEqual({ rowsWritten: 1 });
    expect(rowsOf(path, 'SELECT count(*) AS n FROM audit')).toEqual([{ n: 2 }]);
  });
});

describe('value binding', () => {
  it('binds a BOOLEAN as 1/0 — better-sqlite3 refuses a boolean outright', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id', 'flag'],
        mode: 'append',
      },
      one([
        { id: 1, flag: true },
        { id: 2, flag: false },
      ]),
    );
    expect(result.rowsWritten).toBe(2);
    expect(rowsOf(path, 'SELECT id, flag FROM sink ORDER BY id')).toEqual([
      { id: 1, flag: 1 },
      { id: 2, flag: 0 },
    ]);
  });

  it('binds a bigint beyond MAX_SAFE_INTEGER without narrowing it', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['big'],
        mode: 'append',
      },
      one([{ big: 9007199254740993n }]),
    );
    const db = new Database(path, { readonly: true });
    db.defaultSafeIntegers(true);
    const got = db.prepare('SELECT big FROM sink').get() as { big: bigint };
    db.close();
    expect(got.big).toBe(9007199254740993n);
  });

  it('binds null, a string and a blob', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['name', 'payload', 'note'],
        mode: 'append',
      },
      one([{ name: 'x', payload: new Uint8Array([1, 2, 3]), note: null }]),
    );
    const got = rowsOf(path, 'SELECT name, payload, note FROM sink')[0] as {
      name: string;
      payload: Buffer;
      note: null;
    };
    expect(got.name).toBe('x');
    expect([...got.payload]).toEqual([1, 2, 3]);
    expect(got.note).toBeNull();
  });

  it('REFUSES an absent value rather than binding a silent NULL, and rolls back', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'name'],
          mode: 'append',
        },
        one([{ id: 1, name: 'a' }, { id: 2 } as Record<string, SinkValue>]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/name/);
    expect(rowsOf(path)).toHaveLength(0);
  });

  it('classifies a bigint too large for SQLite as permanent, not transient', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['big'],
          mode: 'append',
        },
        one([{ big: 2n ** 70n }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(rowsOf(path)).toHaveLength(0);
  });
});

describe('write modes', () => {
  it('APPEND leaves existing rows alone', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const write = (id: number) =>
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        one([{ id }]),
      );
    await write(1);
    await write(2);
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('OVERWRITE replaces the table contents', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 1 }, { id: 2 }]),
    );
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'overwrite',
      },
      one([{ id: 9 }]),
    );
    expect(result.rowsWritten).toBe(1);
    expect(rowsOf(path, 'SELECT id FROM sink')).toEqual([{ id: 9 }]);
  });

  it('REFUSES an unrecognised mode rather than silently appending', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 1 }]),
    );
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          // The cast is the test: `mode` is typed, so this can only arrive from
          // a future caller that outruns the type — and the wrong outcome there
          // is not a type error, it is the operator's existing rows quietly
          // surviving a copy that meant to replace them (or the reverse).
          mode: 'replace-all' as SqliteWriteMode,
        },
        one([{ id: 2 }]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toMatch(/unknown copy write mode 'replace-all'/);
    expect(rowsOf(path, 'SELECT id FROM sink')).toEqual([{ id: 1 }]);
  });

  it('OVERWRITE with ZERO source rows EMPTIES the table — that is what overwrite means', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 1 }]),
    );
    async function* nothing(): AsyncIterable<readonly Record<string, SinkValue>[]> {}
    const result = await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'overwrite',
      },
      nothing(),
    );
    expect(result.rowsWritten).toBe(0);
    expect(rowsOf(path)).toHaveLength(0);
  });
});

describe('atomicity (§4)', () => {
  it('a throw from the SOURCE mid-copy leaves the sink in its pre-copy state', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 1 }]),
    );

    async function* explodes(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield [{ id: 2 }, { id: 3 }];
      throw new Error('the source died at row 500000');
    }
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
        },
        explodes(),
      ),
    );
    expect(err.partialWritePossible).toBe(false);
    expect(rowsOf(path, 'SELECT id FROM sink')).toEqual([{ id: 1 }]);
  });

  it('OVERWRITE that fails mid-copy does not lose the rows it was replacing', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      one([{ id: 1 }, { id: 2 }]),
    );
    async function* explodes(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield [{ id: 9 }];
      throw new Error('boom');
    }
    await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'overwrite',
        },
        explodes(),
      ),
    );
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('a constraint violation rolls the whole copy back', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const db = new Database(path);
    db.exec('CREATE TABLE strict_sink (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    db.close();
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'strict_sink' },
          columns: ['id', 'name'],
          mode: 'append',
        },
        one([
          { id: 1, name: 'ok' },
          { id: 2, name: null },
        ]),
      ),
    );
    expect(err.kind).toBe('permanent');
    expect(err.partialWritePossible).toBe(false);
    expect(rowsOf(path, 'SELECT id FROM strict_sink')).toHaveLength(0);
  });
});

describe('the one state the sink cannot prove clean', () => {
  it('reports `partialWritePossible` when the ROLLBACK ITSELF fails — the one state it cannot prove clean', async () => {
    const root = tempRoot();
    const path = seedSink(root);

    // The only mock in this file, and it is here because this branch is
    // otherwise unreachable: SQLite does not offer a way to make a rollback
    // fail on demand. The property is worth reaching for — it is the whole
    // reason the rollback is explicit rather than left to `close()`, which
    // unwinds silently and would let the sink report "nothing landed" without
    // ever having checked. Everything else in this suite runs against a real
    // store.
    const exec = Database.prototype.exec;
    const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
      this: Database.Database,
      sql: string,
    ) {
      if (sql === 'rollback') throw new Error('disk I/O error');
      return exec.call(this, sql);
    });

    try {
      async function* explodes(): AsyncIterable<readonly Record<string, SinkValue>[]> {
        yield [{ id: 1 }];
        throw new Error('the source died');
      }
      const err = await failure(
        writeSqliteDatasetRows(
          {
            nullOnError: [],
            connectionConfig: writableConfig(root, path),
            datasetKind: 'table',
            datasetConfig: { table: 'sink' },
            columns: ['id'],
            mode: 'append',
          },
          explodes(),
        ),
      );
      expect(err.partialWritePossible).toBe(true);
      expect(err.message).toMatch(/rollback FAILED/);
    } finally {
      spy.mockRestore();
    }
  });

  it('DOWNGRADES a transient cause to permanent when the rollback failed (§4.2, applied not just reported)', async () => {
    const root = tempRoot();
    const path = seedSink(root);

    const exec = Database.prototype.exec;
    const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
      this: Database.Database,
      sql: string,
    ) {
      if (sql === 'rollback') throw new Error('disk I/O error');
      return exec.call(this, sql);
    });

    try {
      async function* locked(): AsyncIterable<readonly Record<string, SinkValue>[]> {
        yield [{ id: 1 }];
        // The shape a real lock contention arrives in — and on its own it is
        // `transient`, which is what makes this the dangerous case.
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      const err = await failure(
        writeSqliteDatasetRows(
          {
            nullOnError: [],
            connectionConfig: writableConfig(root, path),
            datasetKind: 'table',
            datasetConfig: { table: 'sink' },
            columns: ['id'],
            mode: 'append',
          },
          locked(),
        ),
      );
      // The whole point. `retryEligible` reads only `kind`, so shipping
      // `transient` next to `partialWritePossible: true` would be a retry from
      // row 0 into a table that may already hold these rows.
      expect(err.partialWritePossible).toBe(true);
      expect(err.kind).toBe('permanent');
      // The same cause WITHOUT a failed rollback stays transient — the downgrade
      // is caused by the unprovable state, not by the cause.
      expect(classifySinkFailure({ kind: 'transient', partialWritePossible: false })).toBe(
        'transient',
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the busy timeout (§9)', () => {
  it('reports a contended store as `transient` FAST, rather than busy-waiting the default 5s', async () => {
    const root = tempRoot();
    const path = seedSink(root);

    // A second connection holding the write lock. better-sqlite3's busy wait is
    // SYNCHRONOUS, so the default 5000ms would freeze the event loop for five
    // seconds; `SQLITE_BUSY_TIMEOUT_MS` is what bounds it.
    const blocker = new Database(path);
    blocker.exec('begin immediate');
    const started = Date.now();
    try {
      const err = await failure(
        writeSqliteDatasetRows(
          {
            nullOnError: [],
            connectionConfig: writableConfig(root, path),
            datasetKind: 'table',
            datasetConfig: { table: 'sink' },
            columns: ['id'],
            mode: 'append',
          },
          one([{ id: 1 }]),
        ),
      );
      const elapsed = Date.now() - started;
      // `transient` is the correct classification: nothing was written, so a
      // retry from row 0 is safe (§4.1).
      expect(err.kind).toBe('transient');
      expect(err.partialWritePossible).toBe(false);
      // The margin is deliberately wide (250ms configured vs 5000ms default), so
      // this asserts the constant is threaded through without being a timing
      // race. Restore the default and it goes red.
      expect(elapsed).toBeLessThan(2000);
    } finally {
      blocker.exec('rollback');
      blocker.close();
    }
  });
});

describe('concurrent writers in ONE process (#1423)', () => {
  /** Several batches, so the sink's between-batch yield actually happens — a
   * single-batch write never yields and would pass with or without the queue. */
  async function* batchesOf(ids: number[]): AsyncIterable<readonly Record<string, SinkValue>[]> {
    for (const id of ids) yield [{ id }];
  }

  const writeTo = (root: string, path: string, ids: number[], signal?: AbortSignal) =>
    writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
        ...(signal === undefined ? {} : { signal }),
      },
      batchesOf(ids),
    );

  it('three copies into one store QUEUE and all land, rather than failing `database is locked`', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const results = await Promise.allSettled([
      writeTo(root, path, [1, 2, 3]),
      writeTo(root, path, [4, 5, 6]),
      writeTo(root, path, [7, 8, 9]),
    ]);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason)))).toEqual([
      { rowsWritten: 3 },
      { rowsWritten: 3 },
      { rowsWritten: 3 },
    ]);
    // Serialised, not interleaved: each copy's rows are contiguous. Which copy
    // goes FIRST is not fixed — the async path confinement before the queue can
    // settle in any order — so the runs are compared as a set.
    const ids = (rowsOf(path, 'SELECT id FROM sink ORDER BY rowid') as { id: number }[]).map(
      (r) => r.id,
    );
    const runs = [ids.slice(0, 3), ids.slice(3, 6), ids.slice(6, 9)].map((r) => r.join(','));
    expect(runs.sort()).toEqual(['1,2,3', '4,5,6', '7,8,9']);
  });

  it('the same FILE under another name (a hard link) still shares one queue', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    // A different path string, the same inode — which is what SQLite's own
    // locks key on. A path-keyed queue would let these two collide.
    const alias = join(root, 'alias.db');
    linkSync(path, alias);
    const results = await Promise.allSettled([
      writeTo(root, path, [1, 2, 3]),
      writeTo(root, alias, [4, 5, 6]),
      writeTo(root, path, [7, 8, 9]),
    ]);
    expect(results.map((r) => (r.status === 'fulfilled' ? 'ok' : String(r.reason)))).toEqual([
      'ok',
      'ok',
      'ok',
    ]);
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY rowid')).toHaveLength(9);
  });

  it('a copy cancelled while QUEUED stops at once as `cancelled`, writes nothing, and the holder commits', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    let releaseHolder!: () => void;
    const gate = new Promise<void>((r) => (releaseHolder = r));
    // Resolved when the sink asks the holder for its SECOND batch — by then it
    // has inserted the first, so it provably holds the slot. Without this the
    // queued copy could win the slot instead (the path confinement before the
    // queue settles in any order).
    let holding!: () => void;
    const isHolding = new Promise<void>((r) => (holding = r));
    async function* held(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield [{ id: 1 }];
      holding();
      await gate;
      yield [{ id: 2 }];
    }
    const holder = writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      held(),
    );
    await isHolding;
    const controller = new AbortController();
    const queued = writeTo(root, path, [99], controller.signal);
    // Long enough to reach `acquire` past its async confinement. Were the abort
    // to land sooner, the pre-queue abort check would report the same outcome.
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    // Settles while the holder is still mid-transaction — a cancel does not
    // wait out somebody else's copy.
    const err = await failure(queued);
    expect(err.kind).toBe('cancelled');
    releaseHolder();
    await expect(holder).resolves.toEqual({ rowsWritten: 2 });
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY rowid')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('copies into DIFFERENT stores are not serialised', async () => {
    const root = tempRoot();
    const a = seedSink(root, 'a.db');
    const b = seedSink(root, 'b.db');
    let releaseA!: () => void;
    const gate = new Promise<void>((r) => (releaseA = r));
    async function* held(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield [{ id: 1 }];
      await gate;
    }
    const holder = writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, a),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
      },
      held(),
    );
    // Completes while `a.db`'s copy is still open: a different key never queues.
    await expect(writeTo(root, b, [5, 6])).resolves.toEqual({ rowsWritten: 2 });
    releaseA();
    await holder;
  });
});

describe('a streaming READER of the same store in one process (#1489)', () => {
  const sinkConfig = (root: string, path: string) => ({
    nullOnError: [] as string[],
    connectionConfig: writableConfig(root, path),
    datasetKind: 'table' as const,
    datasetConfig: { table: 'sink' },
    columns: ['id'],
    mode: 'append' as const,
  });

  /** A reader parked mid-scan: it has stepped once, so it holds the SHARED lock. */
  async function parkedReader(root: string, path: string) {
    const seed = new Database(path);
    const ins = seed.prepare('INSERT INTO t (id, name) VALUES (?, ?)');
    for (let i = 1; i <= 5; i += 1) ins.run(i, `r${i}`);
    seed.close();
    const reader = readSqliteDatasetBatches({
      connectionConfig: { roots: [root], path },
      datasetKind: 'table',
      datasetConfig: { table: 't' },
      batchRows: 1,
    });
    await reader.next();
    return reader;
  }

  it("a commit that meets the reader's shared lock WAITS for it to drain, then lands", async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const reader = await parkedReader(root, path);
    const write = writeSqliteDatasetRows(sinkConfig(root, path), one([{ id: 1 }, { id: 2 }]));
    // Drained only after the commit has met the lock: a synchronous busy wait
    // would freeze this timer and fail `database is locked`.
    setTimeout(() => {
      void (async () => {
        for await (const _batch of reader) void _batch;
      })();
    }, 60);
    await expect(write).resolves.toEqual({ rowsWritten: 2 });
    expect(rowsOf(path, 'SELECT id FROM sink ORDER BY rowid')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('a cancel while the commit waits stops it as `cancelled` and lands nothing', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const reader = await parkedReader(root, path);
    const controller = new AbortController();
    const write = writeSqliteDatasetRows(
      { ...sinkConfig(root, path), signal: controller.signal },
      one([{ id: 1 }]),
    );
    setTimeout(() => controller.abort(), 40);
    const err = await failure(write);
    expect(err.kind).toBe('cancelled');
    await reader.return();
    expect(rowsOf(path, 'SELECT id FROM sink')).toEqual([]);
  });
});

describe('cancellation (§10)', () => {
  it('aborts at a batch boundary and leaves the sink in its pre-copy state', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const controller = new AbortController();
    // THREE batches, and `pulled`, are what make this a BATCH-BOUNDARY test
    // rather than a "cancelled eventually" one. `for await` pulls before the
    // body runs, so batch two is always drawn from the source; what the in-loop
    // check decides is whether the copy stops THERE. Without it, batch two is
    // inserted and batch three is pulled and inserted too, and only the
    // pre-commit check refuses — the same `cancelled` and the same empty table,
    // reached after doing all the work the abort was meant to stop.
    let pulled = 0;
    async function* threeBatches(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      pulled += 1;
      yield [{ id: 1 }];
      controller.abort();
      pulled += 1;
      yield [{ id: 2 }];
      pulled += 1;
      yield [{ id: 3 }];
    }
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
          signal: controller.signal,
        },
        threeBatches(),
      ),
    );
    expect(err.kind).toBe('cancelled');
    expect(err.partialWritePossible).toBe(false);
    expect(pulled).toBe(2);
    expect(rowsOf(path)).toHaveLength(0);
  });

  it('refuses an ALREADY-aborted signal BEFORE opening the store', async () => {
    const root = tempRoot();
    // A path that does not exist, which is the whole trick: if the pre-open
    // check is doing its job the answer is `cancelled`; if the copy opens first
    // and only notices the abort later, the answer is `permanent` ("cannot open
    // the sqlite database"). Nothing else distinguishes the two.
    const path = join(root, 'never-created.db');
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: { roots: [root], path, writable: true },
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          mode: 'append',
          signal: AbortSignal.abort(),
        },
        one([{ id: 1 }]),
      ),
    );
    expect(err.kind).toBe('cancelled');
  });
});

describe('progress (§5)', () => {
  it('reports a running total per BATCH, never per row', async () => {
    const root = tempRoot();
    const path = seedSink(root);
    const seen: number[] = [];
    async function* batches(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield [{ id: 1 }, { id: 2 }];
      yield [{ id: 3 }];
    }
    await writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id'],
        mode: 'append',
        onBatch: (rowsWritten) => seen.push(rowsWritten),
      },
      batches(),
    );
    expect(seen).toEqual([2, 3]);
  });
});

describe('classifySinkFailure (§4.2)', () => {
  it('passes everything through when no partial write is possible', () => {
    for (const kind of ['transient', 'permanent', 'auth', 'rate_limit', 'cancelled'] as const) {
      expect(classifySinkFailure({ kind, partialWritePossible: false })).toBe(kind);
    }
  });

  it('downgrades a RETRYABLE kind to permanent when rows may already have landed', () => {
    expect(classifySinkFailure({ kind: 'transient', partialWritePossible: true })).toBe(
      'permanent',
    );
    expect(classifySinkFailure({ kind: 'rate_limit', partialWritePossible: true })).toBe(
      'permanent',
    );
  });

  it('leaves `cancelled` alone — it is already never retried, and the label carries information', () => {
    expect(classifySinkFailure({ kind: 'cancelled', partialWritePossible: true })).toBe(
      'cancelled',
    );
  });
});

describe('Skip incompatible rows (#1600 OR41 C6d-1)', () => {
  const ddl =
    'create table sink (id integer primary key, note text not null check (length(note) < 10));';
  async function* two(
    ...batches: Record<string, SinkValue>[][]
  ): AsyncIterable<readonly Record<string, SinkValue>[]> {
    for (const batch of batches) yield batch;
  }
  const rows = (): [Record<string, SinkValue>[], Record<string, SinkValue>[]] => [
    [
      { id: 1, note: 'a' },
      { id: 1, note: 'dup' },
      { id: 2, note: null },
    ],
    [
      { id: 3, note: 'far too long' },
      { id: 4, note: 'ok' },
    ],
  ];
  function copy(
    root: string,
    path: string,
    opts: {
      mode?: SqliteWriteMode;
      onRowRejected?: ((position: number, reason: string) => void) | null;
      ticks?: number[];
    },
    batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
  ) {
    return writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id', 'note'],
        mode: opts.mode ?? 'append',
        onRowRejected: opts.onRowRejected ?? null,
        ...(opts.ticks === undefined ? {} : { onBatch: (n: number) => opts.ticks?.push(n) }),
      },
      batches,
    );
  }

  it('skips each row the store rejects, by its position in its batch, and keeps the rest', async () => {
    const root = tempRoot();
    const path = storeWith(root, ddl);
    const rejected: [number, string][] = [];
    const ticks: number[] = [];
    const result = await copy(
      root,
      path,
      { onRowRejected: (p, r) => rejected.push([p, r]), ticks },
      two(...rows()),
    );
    expect(rejected).toEqual([
      [1, 'UNIQUE constraint failed: sink.id'],
      [2, 'NOT NULL constraint failed: sink.note'],
      [0, 'CHECK constraint failed: length(note) < 10'],
    ]);
    expect(result.rowsWritten).toBe(2);
    expect(ticks).toEqual([1, 2]);
    expect(rowsOf(path, 'select id, note from sink order by id')).toEqual([
      { id: 1, note: 'a' },
      { id: 4, note: 'ok' },
    ]);
  });

  it('off, the first rejected row fails the copy and nothing lands, as before C6d', async () => {
    const root = tempRoot();
    const path = storeWith(root, ddl);
    const err = await failure(copy(root, path, {}, two(...rows())));
    expect(err.kind).toBe('permanent');
    expect(err.message).toContain('UNIQUE constraint failed: sink.id');
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it("does not skip a trigger's rejection, which fails the copy as on PostgreSQL", async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      ddl,
      "create trigger no before insert on sink when new.id = 4 begin select raise(abort, 'no 4'); end;",
    );
    const err = await failure(copy(root, path, { onRowRejected: () => {} }, two(...rows())));
    expect(err.message).toContain('no 4');
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it("fails the copy on a trigger's RAISE(ROLLBACK), which ends the transaction", async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      "create table sink (id integer primary key, note text check (note <> 'x'));",
      "create trigger rb before insert on sink when new.id = 2 begin select raise(rollback, 'gone'); end;",
    );
    const err = await failure(
      copy(
        root,
        path,
        { onRowRejected: () => {} },
        one([
          { id: 1, note: 'a' },
          { id: 2, note: 'b' },
          { id: 3, note: 'c' },
        ]),
      ),
    );
    expect(err.message).toContain('gone');
    // Row 3 must not have been inserted outside the transaction, in autocommit.
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it('fails the copy on an ON CONFLICT ROLLBACK constraint, which ends the transaction', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'create table sink (id integer primary key on conflict rollback, note text);',
    );
    const err = await failure(
      copy(
        root,
        path,
        { onRowRejected: () => {} },
        one([
          { id: 1, note: 'a' },
          { id: 1, note: 'b' },
          { id: 3, note: 'c' },
        ]),
      ),
    );
    expect(err.message).toContain('UNIQUE constraint failed: sink.id');
    // Not skipped: the conflict took row 1 with it, and row 3 would land alone.
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it('under Overwrite, replaces the rows and still skips the rejected one', async () => {
    const root = tempRoot();
    const path = storeWith(root, ddl, "insert into sink values (9, 'old');");
    const rejected: number[] = [];
    const result = await copy(
      root,
      path,
      { mode: 'overwrite', onRowRejected: (p) => rejected.push(p) },
      two(...rows()),
    );
    expect(rejected).toEqual([1, 2, 0]);
    expect(result.rowsWritten).toBe(2);
    expect(rowsOf(path, 'select id from sink order by id')).toEqual([{ id: 1 }, { id: 4 }]);
  });

  it('refuses it with Upsert', async () => {
    const root = tempRoot();
    const path = storeWith(root, ddl);
    const err = await failure(
      copy(root, path, { mode: 'upsert', onRowRejected: () => {} }, two(...rows())),
    );
    expect(err.kind).toBe('permanent');
    expect(err.message).toContain('Skip incompatible rows does not apply to Upsert');
  });
});

describe('Verify after copy (#1600 OR41 C6e-1)', () => {
  // A trigger that discards a row the store was sent, so it keeps fewer than it
  // took: the inconsistency the check exists to catch.
  const ignoreTwo =
    'create trigger drop2 before insert on sink when new.id = 2 begin select raise(ignore); end;';
  const three = (): Record<string, SinkValue>[] => [
    { id: 1, note: 'a' },
    { id: 2, note: 'b' },
    { id: 3, note: 'c' },
  ];
  function copy(
    root: string,
    path: string,
    opts: {
      mode?: SqliteWriteMode;
      verifyBeforeCommit?: ((rowsWritten: number) => string | null) | null;
    },
  ) {
    return writeSqliteDatasetRows(
      {
        nullOnError: [],
        connectionConfig: writableConfig(root, path),
        datasetKind: 'table',
        datasetConfig: { table: 'sink' },
        columns: ['id', 'note'],
        mode: opts.mode ?? 'append',
        verifyBeforeCommit: opts.verifyBeforeCommit ?? null,
      },
      one(three()),
    );
  }

  it("hands the check the store's own count, and a reason rolls everything back", async () => {
    const root = tempRoot();
    const path = storeWith(root, 'create table sink (id integer, note text);', ignoreTwo);
    const seen: number[] = [];
    const err = await failure(
      copy(root, path, {
        verifyBeforeCommit: (n) => {
          seen.push(n);
          return 'kept 2 of 3';
        },
      }),
    );
    expect(seen).toEqual([2]);
    expect(err.kind).toBe('permanent');
    expect(err.partialWritePossible).toBe(false);
    expect(err.message).toBe('kept 2 of 3');
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it('rolls back an Overwrite, so the old rows are still there', async () => {
    const root = tempRoot();
    const path = storeWith(
      root,
      'create table sink (id integer, note text);',
      `${ignoreTwo} insert into sink values (9, 'old');`,
    );
    await failure(copy(root, path, { mode: 'overwrite', verifyBeforeCommit: () => 'no' }));
    expect(rowsOf(path, 'select id from sink')).toEqual([{ id: 9 }]);
  });

  it('commits when the check passes', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'create table sink (id integer, note text);');
    const result = await copy(root, path, { verifyBeforeCommit: () => null });
    expect(result.rowsWritten).toBe(3);
    expect(rowsOf(path, 'select id from sink order by id')).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
  });

  it('a cancel after the last batch wins over the check, which never runs', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'create table sink (id integer, note text);');
    const controller = new AbortController();
    async function* thenCancel(): AsyncIterable<readonly Record<string, SinkValue>[]> {
      yield three();
      controller.abort();
    }
    let ran = false;
    const err = await failure(
      writeSqliteDatasetRows(
        {
          nullOnError: [],
          connectionConfig: writableConfig(root, path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id', 'note'],
          mode: 'append',
          signal: controller.signal,
          verifyBeforeCommit: () => {
            ran = true;
            return 'unverified';
          },
        },
        thenCancel(),
      ),
    );
    expect(err.kind).toBe('cancelled');
    expect(ran).toBe(false);
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });

  it('refuses it with Upsert, before anything is written', async () => {
    const root = tempRoot();
    const path = storeWith(root, 'create table sink (id integer primary key, note text);');
    const err = await failure(copy(root, path, { mode: 'upsert', verifyBeforeCommit: () => null }));
    expect(err.kind).toBe('permanent');
    expect(err.message).toBe('Verify after copy does not apply to Upsert');
    expect(rowsOf(path, 'select id from sink')).toEqual([]);
  });
});
