import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations } from '../migrate.js';

const MIGRATION = '0055_1404_azure_blob_connection_kind.sql';

/**
 * #1404 OR13 S4a (0055) — the `azure_blob` connection kind on an UPGRADING DB: every
 * existing connection row survives the table-recreate with all fourteen
 * columns, and an `azure_blob` row is accepted only after it.
 */
describe('0055 migration: the azure_blob connection kind', () => {
  function upgradingDb(): Database.Database {
    const before = mkdtempSync(join(tmpdir(), 'pre-0055-'));
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file < MIGRATION) {
        copyFileSync(join(MIGRATIONS_DIR, file), join(before, file));
      }
    }
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(sqlite, before);
    return sqlite;
  }

  const insert = (sqlite: Database.Database, id: string, kind: string) =>
    sqlite
      .prepare(
        `INSERT INTO connections
           (id, resource_id, owner_id, name, kind, config, parameters, description, annotations,
            secret_status, enabled, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, '{"roots":["/data"]}', '["maxBytes"]', 'kept', '["tag"]',
            'not_required', 0, 5, 6)`,
      )
      .run(id, `res_${id}`, `name ${id}`, kind);

  it('refuses an azure_blob row before it and accepts one after it', () => {
    const sqlite = upgradingDb();
    expect(() => insert(sqlite, 'early', 'azure_blob')).toThrow(/CHECK constraint/);
    runMigrations(sqlite);
    insert(sqlite, 'late', 'azure_blob');
    const row = sqlite.prepare('SELECT kind FROM connections WHERE id = ?').get('late') as {
      kind: string;
    };
    expect(row.kind).toBe('azure_blob');
  });

  it('keeps every existing row and every column across the recreate', () => {
    const sqlite = upgradingDb();
    insert(sqlite, 'fs_1', 'fs');
    const before = sqlite.prepare('SELECT * FROM connections').all();
    const { applied } = runMigrations(sqlite);
    expect(applied).toContain(MIGRATION);
    expect(sqlite.prepare('SELECT * FROM connections').all()).toEqual(before);
    const indexes = (sqlite.prepare("PRAGMA index_list('connections')").all() as { name: string }[])
      .map((index) => index.name)
      .filter((name) => !name.startsWith('sqlite_autoindex'))
      .sort();
    expect(indexes).toEqual(['connections_owner_id_idx', 'connections_owner_resource_id_idx']);
  });
});
