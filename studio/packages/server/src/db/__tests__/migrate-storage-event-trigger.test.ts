import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getTrigger } from '../../repo/triggers.js';
import { MIGRATIONS_DIR, runMigrations } from '../migrate.js';
import * as schema from '../schema.js';

/**
 * #1408 OR17 — 0059 recreates `triggers` to widen its mode CHECK. On an
 * UPGRADING DB (every migration before it applied, rows saved, then
 * `runMigrations` on the same connection, as 0052's test does) every trigger
 * must come through unchanged, with no watch, and the rows that hang off a
 * trigger must keep pointing at it: the rebuild runs with foreign keys off, so
 * the DROP must not have fired their SET NULL or CASCADE.
 */
const MIGRATION = '0059_1408_storage_event_trigger.sql';

function preMigrated(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(
    'CREATE TABLE IF NOT EXISTS __migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);',
  );
  sqlite.pragma('foreign_keys = OFF');
  const pre = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql') && name < '0059')
    .sort();
  for (const file of pre) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    sqlite
      .prepare('INSERT INTO __migrations (name, applied_at) VALUES (?, ?)')
      .run(file, new Date().toISOString());
  }
  sqlite.pragma('foreign_keys = ON');
  return sqlite;
}

function seed(sqlite: Database.Database): void {
  sqlite.exec(`
    INSERT INTO pipelines (id, resource_id, owner_id, name, created_at, updated_at)
      VALUES ('p1', 'res_p1', 'local', 'P', 1, 1);
    INSERT INTO pipeline_versions (id, resource_id, pipeline_id, version, params, outputs, nodes, edges, catalog_version, created_at)
      VALUES ('pv1', 'res_pv1', 'p1', 1, '[]', '[]', '[]', '[]', 1, 1);
    INSERT INTO triggers (id, resource_id, owner_id, name, pipeline_version_id, params, mode, schedule, event, window, concurrency, enabled, created_at, updated_at, version_binding)
      VALUES ('trig_1', 'res_t1', 'local', 'Nightly', 'pv1', '{"a":1}', 'schedule', '0 2 * * *', NULL, NULL, '{"policy":"queue"}', 1, 1, 2, 'live');
    INSERT INTO triggers (id, resource_id, owner_id, name, pipeline_version_id, params, mode, event, concurrency, enabled, created_at, updated_at)
      VALUES ('trig_2', 'res_t2', 'local', 'Orders', 'pv1', '{}', 'event', '{"name":"order.placed"}', '{"policy":"queue"}', 1, 1, 1);
    INSERT INTO runs (id, owner_id, pipeline_version_id, trigger_id, params, status, started_at)
      VALUES ('run_1', 'local', 'pv1', 'trig_1', '{}', 'success', 1);
    INSERT INTO webhook_deliveries (id, trigger_id, idempotency_key, outcome, run_id, received_at)
      VALUES ('wd_1', 'trig_2', 'k1', 'started', 'run_1', 1);
  `);
}

describe('0059 migration: the storage_event mode on an upgrading DB', () => {
  it('keeps every trigger as it was, with no watch', () => {
    const sqlite = preMigrated();
    seed(sqlite);
    expect(runMigrations(sqlite).applied).toContain(MIGRATION);
    const db = drizzle({ client: sqlite, schema });

    expect(getTrigger(db, 'trig_1')).toMatchObject({
      resourceId: 'res_t1',
      name: 'Nightly',
      pipelineVersionId: 'pv1',
      params: { a: 1 },
      mode: 'schedule',
      schedule: '0 2 * * *',
      versionBinding: 'live',
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      storageEvent: null,
    });
    expect(getTrigger(db, 'trig_2')).toMatchObject({
      mode: 'event',
      event: { name: 'order.placed' },
      storageEvent: null,
    });
  });

  it("leaves a run's trigger and a delivery's trigger in place", () => {
    const sqlite = preMigrated();
    seed(sqlite);
    runMigrations(sqlite);
    expect(sqlite.prepare("SELECT trigger_id FROM runs WHERE id = 'run_1'").get()).toEqual({
      trigger_id: 'trig_1',
    });
    expect(
      sqlite.prepare("SELECT trigger_id FROM webhook_deliveries WHERE id = 'wd_1'").get(),
    ).toEqual({ trigger_id: 'trig_2' });
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('accepts the storage_event mode and still refuses an unknown one', () => {
    const sqlite = preMigrated();
    runMigrations(sqlite);
    const insert = (mode: string) =>
      sqlite
        .prepare(
          `INSERT INTO triggers (id, owner_id, name, params, mode, concurrency, enabled, created_at, updated_at)
           VALUES (?, 'local', 'T', '{}', ?, '{"policy":"queue"}', 0, 1, 1)`,
        )
        .run(`t_${mode}`, mode);
    expect(() => insert('storage_event')).not.toThrow();
    expect(() => insert('file_drop')).toThrow(/CHECK/);
  });

  it("drops a trigger's seen files and baseline with the trigger", () => {
    const sqlite = preMigrated();
    seed(sqlite);
    runMigrations(sqlite);
    sqlite.exec(`
      INSERT INTO storage_event_baselines (trigger_id, config_epoch, taken_at) VALUES ('trig_1', 'e1', 1);
      INSERT INTO storage_event_objects (trigger_id, config_epoch, path, version, seen_at)
        VALUES ('trig_1', 'e1', 'a.csv', '1:2026', 1);
      DELETE FROM triggers WHERE id = 'trig_1';
    `);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM storage_event_baselines').get()).toEqual({
      n: 0,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM storage_event_objects').get()).toEqual({
      n: 0,
    });
  });
});
