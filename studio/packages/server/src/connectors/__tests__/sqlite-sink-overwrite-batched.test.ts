import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { COPY_BATCH_ROWS } from '../../limits.js';
import { writeSqliteDatasetRows, type SinkValue, type SqliteWriteMode } from '../sqlite-sink.js';
import { cleanupTempRoots, tempRoot, writableConfig } from './sqlite-fixtures.js';

/**
 * #1126 — `overwrite`/`truncate` empty the table in COPY_BATCH_ROWS-sized
 * statements, yielding to the event loop between them (§9), instead of one
 * unbounded synchronous DELETE. A WITHOUT ROWID table has no rowid to walk, so
 * it keeps the single statement. Every assertion reads the store back.
 */

afterEach(cleanupTempRoots);

const BATCHES = 20;
const ROWS = COPY_BATCH_ROWS * BATCHES + 7;

async function* none(): AsyncIterable<readonly Record<string, SinkValue>[]> {
  // a zero-row source
}

function store(ddl: string, after = ''): { root: string; path: string } {
  const root = tempRoot();
  const path = join(root, 'ow.db');
  const db = new Database(path);
  db.exec(ddl);
  const insert = db.prepare('INSERT INTO sink (id) VALUES (?)');
  db.transaction(() => {
    for (let i = 1; i <= ROWS; i += 1) insert.run(i);
  })();
  if (after !== '') db.exec(after);
  db.close();
  return { root, path };
}

function count(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM sink').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Run an overwrite of an empty source and count the event-loop turns it allowed. */
async function overwriteCountingTurns(
  at: { root: string; path: string },
  mode: SqliteWriteMode,
): Promise<number> {
  let turns = 0;
  let running = true;
  const ticker = (async () => {
    while (running) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      turns += 1;
    }
  })();
  await writeSqliteDatasetRows(
    {
      connectionConfig: writableConfig(at.root, at.path),
      datasetKind: 'table',
      datasetConfig: { table: 'sink' },
      columns: ['id'],
      nullOnError: [],
      mode,
    },
    none(),
  );
  running = false;
  await ticker;
  return turns;
}

describe('overwrite empties the table in batches', () => {
  it('empties a rowid table and yields to the event loop between batches', async () => {
    const at = store('CREATE TABLE sink (id INTEGER)');
    const turns = await overwriteCountingTurns(at, 'overwrite');
    expect(count(at.path)).toBe(0);
    // One yield per batch boundary. The writer's other awaits add a few turns of
    // their own, so an unbatched delete lands well below this.
    expect(turns).toBeGreaterThanOrEqual(BATCHES);
  });

  it('truncate is the same batched delete', async () => {
    const at = store('CREATE TABLE sink (id INTEGER)');
    const turns = await overwriteCountingTurns(at, 'truncate');
    expect(count(at.path)).toBe(0);
    expect(turns).toBeGreaterThanOrEqual(BATCHES);
  });

  it('empties a foreign-key parent, cascading to its children', async () => {
    const at = store(
      'CREATE TABLE sink (id INTEGER PRIMARY KEY);' +
        'CREATE TABLE child (sink_id INTEGER REFERENCES sink(id) ON DELETE CASCADE)',
      'INSERT INTO child VALUES (1), (2)',
    );
    await overwriteCountingTurns(at, 'overwrite');
    expect(count(at.path)).toBe(0);
    const db = new Database(at.path, { readonly: true });
    expect(db.prepare('SELECT count(*) AS n FROM child').get()).toEqual({ n: 0 });
    db.close();
  });

  it('still empties a WITHOUT ROWID table, which has no rowid to walk', async () => {
    const at = store('CREATE TABLE sink (id INTEGER PRIMARY KEY) WITHOUT ROWID');
    await overwriteCountingTurns(at, 'overwrite');
    expect(count(at.path)).toBe(0);
  });

  it('still empties a table whose own column is named rowid', async () => {
    const root = tempRoot();
    const path = join(root, 'ow.db');
    const db = new Database(path);
    db.exec('CREATE TABLE sink (id INTEGER, rowid TEXT, _rowid_ TEXT, oid TEXT)');
    const insert = db.prepare('INSERT INTO sink (id, rowid, _rowid_, oid) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < COPY_BATCH_ROWS + 5; i += 1) insert.run(i, 'x', 'x', 'x');
    db.close();
    await overwriteCountingTurns({ root, path }, 'overwrite');
    expect(count(path)).toBe(0);
  });

  it('a failure after the delete restores every row', async () => {
    const at = store('CREATE TABLE sink (id INTEGER)');
    await expect(
      writeSqliteDatasetRows(
        {
          connectionConfig: writableConfig(at.root, at.path),
          datasetKind: 'table',
          datasetConfig: { table: 'sink' },
          columns: ['id'],
          nullOnError: [],
          mode: 'overwrite',
          verifyBeforeCommit: () => 'forced failure',
        },
        none(),
      ),
    ).rejects.toThrow();
    expect(count(at.path)).toBe(ROWS);
  });
});
