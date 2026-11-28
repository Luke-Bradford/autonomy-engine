import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getTrigger } from '../../repo/triggers.js';
import { MIGRATIONS_DIR, runMigrations } from '../migrate.js';
import * as schema from '../schema.js';

/**
 * #1483 — `triggers.version_binding` on an UPGRADING DB: every migration before
 * 0052 applied directly, a bound trigger saved, then `runMigrations` on the same
 * connection (0051's convention). The existing trigger must read `pin`, so it
 * keeps running the version it was bound to.
 */
const MIGRATION = '0052_1483_trigger_version_binding.sql';

function preMigrated(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  sqlite.exec(
    'CREATE TABLE IF NOT EXISTS __migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);',
  );
  const pre = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql') && name < '0052')
    .sort();
  for (const file of pre) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    sqlite
      .prepare('INSERT INTO __migrations (name, applied_at) VALUES (?, ?)')
      .run(file, new Date().toISOString());
  }
  return sqlite;
}

describe('0052 migration: version_binding on an upgrading DB', () => {
  it('backfills an existing trigger as pin, keeping its version', () => {
    const sqlite = preMigrated();
    sqlite
      .prepare(
        `INSERT INTO pipelines (id, resource_id, owner_id, name, created_at, updated_at)
         VALUES ('p1', 'res_p1', 'local', 'P', 1, 1)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO pipeline_versions (id, resource_id, pipeline_id, version, params, outputs, nodes, edges, catalog_version, created_at)
         VALUES ('pv1', 'res_pv1', 'p1', 1, '[]', '[]', '[]', '[]', 1, 1)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO triggers (id, resource_id, owner_id, name, pipeline_version_id, params, mode, concurrency, enabled, created_at, updated_at)
         VALUES ('trig_1', 'res_t1', 'local', 'T', 'pv1', '{}', 'manual', '{"policy":"queue"}', 1, 1, 1)`,
      )
      .run();

    expect(runMigrations(sqlite).applied).toContain(MIGRATION);
    const db = drizzle({ client: sqlite, schema });
    const trigger = getTrigger(db, 'trig_1');
    expect(trigger?.versionBinding).toBe('pin');
    expect(trigger?.pipelineVersionId).toBe('pv1');
  });

  it('refuses a value outside pin, latest and live', () => {
    const sqlite = preMigrated();
    runMigrations(sqlite);
    sqlite.pragma('foreign_keys = OFF');
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO triggers (id, owner_id, name, params, mode, concurrency, enabled, created_at, updated_at, version_binding)
           VALUES ('t2', 'local', 'T', '{}', 'manual', '{"policy":"queue"}', 0, 1, 1, 'newest')`,
        )
        .run(),
    ).toThrow(/CHECK/);
  });
});
