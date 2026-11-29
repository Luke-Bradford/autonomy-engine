import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RERUN_KINDS } from '@autonomy-studio/shared';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../migrate.js';

const MIGRATION = '0053_1484_runs_rerun_kind.sql';

/**
 * #1484 OR35 M4 (0053) — `runs.rerun_kind` on an UPGRADING DB: a run that was
 * already a rerun (only rerun-from-failed existed before this column) reads
 * `from_failed`, and an original run stays `null`.
 *
 * Migrates a fresh DB with every migration BEFORE 0053 (copied to a temp dir),
 * seeds the two rows, then runs the real directory, which applies 0053 alone.
 */
describe('0053 migration: runs.rerun_kind on an upgrading DB', () => {
  function upgradingDb(): Database.Database {
    const before = mkdtempSync(join(tmpdir(), 'pre-0053-'));
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file < MIGRATION) {
        copyFileSync(join(MIGRATIONS_DIR, file), join(before, file));
      }
    }
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(sqlite, before);
    sqlite
      .prepare(
        'INSERT INTO pipelines (id, owner_id, name, created_at, updated_at) VALUES (?, NULL, ?, 1, 1)',
      )
      .run('pipe_1', 'P');
    sqlite
      .prepare(
        `INSERT INTO pipeline_versions
           (id, pipeline_id, version, params, outputs, nodes, edges, catalog_version, created_at)
         VALUES (?, ?, 1, '[]', '[]', '[]', '[]', 1, 1)`,
      )
      .run('pv_1', 'pipe_1');
    const insertRun = sqlite.prepare(
      `INSERT INTO runs (id, owner_id, pipeline_version_id, params, status, started_at, rerun_of)
       VALUES (?, NULL, 'pv_1', '{}', 'failure', 1, ?)`,
    );
    insertRun.run('run_source', null);
    insertRun.run('run_rerun', 'run_source');
    return sqlite;
  }

  function kindOf(sqlite: Database.Database, id: string): string | null {
    const row = sqlite.prepare('SELECT rerun_kind FROM runs WHERE id = ?').get(id) as {
      rerun_kind: string | null;
    };
    return row.rerun_kind;
  }

  it('marks an existing rerun from_failed and leaves an original run null', () => {
    const sqlite = upgradingDb();
    const { applied } = runMigrations(sqlite);
    // First, not alone: later migrations (0054 on) apply in the same run.
    expect(applied[0]).toBe(MIGRATION);
    expect(kindOf(sqlite, 'run_rerun')).toBe('from_failed');
    expect(kindOf(sqlite, 'run_source')).toBeNull();
  });

  it('accepts every kind in RERUN_KINDS', () => {
    const sqlite = upgradingDb();
    runMigrations(sqlite);
    for (const kind of RERUN_KINDS) {
      sqlite.prepare(`UPDATE runs SET rerun_kind = ? WHERE id = 'run_rerun'`).run(kind);
      expect(kindOf(sqlite, 'run_rerun')).toBe(kind);
    }
  });

  it('refuses a kind outside the set', () => {
    const sqlite = upgradingDb();
    runMigrations(sqlite);
    expect(() =>
      sqlite.prepare(`UPDATE runs SET rerun_kind = 'sideways' WHERE id = 'run_rerun'`).run(),
    ).toThrow(/CHECK/);
  });
});
