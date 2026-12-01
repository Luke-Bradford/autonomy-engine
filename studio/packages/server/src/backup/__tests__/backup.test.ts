import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_NAME_PATTERN } from '@autonomy-studio/shared';
import { openDb, type DbHandle } from '../../db/client.js';
import {
  BackupInvalidError,
  applyStagedRestore,
  backupFileName,
  cancelRestore,
  createBackup,
  listBackups,
  pendingRestore,
  resolveBackupConfig,
  restoreNow,
  stageRestore,
} from '../backup.js';
import { runBackupCli } from '../cli.js';

let dir: string;
let dbPath: string;
let backupDir: string;
let handle: DbHandle;

function insertSecret(sqlite: Database.Database, id: string): void {
  sqlite
    .prepare(
      'INSERT INTO secrets (id, ref, ciphertext, owner_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, `ref-${id}`, `cipher-${id}`, 'local', id, 1);
}

function secretIds(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM secrets ORDER BY id').all() as { id: string }[]).map(
      (r) => r.id,
    );
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-backup-test-'));
  dbPath = join(dir, 'app.sqlite');
  backupDir = join(dir, 'backups');
  handle = openDb(dbPath);
  insertSecret(handle.sqlite, 'a');
});

afterEach(() => {
  if (handle.sqlite.open) handle.sqlite.close();
});

describe('backupFileName', () => {
  it('matches the shared name pattern', () => {
    expect(backupFileName(Date.UTC(2026, 11, 1, 8, 30, 5, 42))).toBe(
      'studio-20261201T083005042Z.sqlite',
    );
    expect(BACKUP_NAME_PATTERN.test(backupFileName(0))).toBe(true);
  });
});

describe('createBackup', () => {
  it('writes a readable SQLite copy that holds the secrets rows', async () => {
    const file = await createBackup(handle.sqlite, { dir: backupDir, retain: 3 }, 1_000);
    expect(file.name).toBe(backupFileName(1_000));
    expect(file.sizeBytes).toBeGreaterThan(0);
    expect(file.createdAtMs).toBe(1_000);
    expect(secretIds(join(backupDir, file.name))).toEqual(['a']);
  });

  it('keeps only the newest `retain` backups', async () => {
    for (const t of [1_000, 2_000, 3_000, 4_000]) {
      await createBackup(handle.sqlite, { dir: backupDir, retain: 2 }, t);
    }
    expect(listBackups(backupDir).map((b) => b.createdAtMs)).toEqual([4_000, 3_000]);
  });

  it('never deletes a file that is not a backup', async () => {
    await createBackup(handle.sqlite, { dir: backupDir, retain: 1 }, 1_000);
    writeFileSync(join(backupDir, 'notes.txt'), 'keep me');
    await createBackup(handle.sqlite, { dir: backupDir, retain: 1 }, 2_000);
    expect(readdirSync(backupDir).sort()).toEqual(['notes.txt', backupFileName(2_000)]);
  });

  it('does not overwrite a backup taken in the same millisecond', async () => {
    const a = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    const b = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    expect(a.name).not.toBe(b.name);
    expect(BACKUP_NAME_PATTERN.test(b.name)).toBe(true);
    expect(listBackups(backupDir)).toHaveLength(2);
  });
});

describe('listBackups', () => {
  it('is empty when the directory does not exist', () => {
    expect(listBackups(join(dir, 'nope'))).toEqual([]);
  });
});

describe('resolveBackupConfig', () => {
  it('defaults to backups/ beside the DB, daily, keeping 7', () => {
    expect(resolveBackupConfig({}, dbPath)).toEqual({
      dir: join(dir, 'backups'),
      intervalMs: 24 * 60 * 60 * 1000,
      retain: 7,
    });
  });

  it('reads the env values, and 0 hours turns the schedule off', () => {
    expect(
      resolveBackupConfig(
        {
          AUTONOMY_BACKUP_DIR: join(dir, 'elsewhere'),
          AUTONOMY_BACKUP_INTERVAL_HOURS: '0',
          AUTONOMY_BACKUP_RETAIN: '3',
        },
        dbPath,
      ),
    ).toEqual({ dir: join(dir, 'elsewhere'), intervalMs: 0, retain: 3 });
  });

  it.each([
    ['AUTONOMY_BACKUP_INTERVAL_HOURS', '-1'],
    ['AUTONOMY_BACKUP_INTERVAL_HOURS', '1.5'],
    ['AUTONOMY_BACKUP_RETAIN', '0'],
    ['AUTONOMY_BACKUP_RETAIN', 'many'],
  ])('refuses %s=%s, naming the variable', (name, value) => {
    expect(() => resolveBackupConfig({ [name]: value }, dbPath)).toThrow(name);
  });
});

describe('restore', () => {
  async function backupWithOnlyA(): Promise<string> {
    const file = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    insertSecret(handle.sqlite, 'b');
    return join(backupDir, file.name);
  }

  it('refuses a file that is not SQLite', () => {
    const junk = join(dir, 'junk.sqlite');
    writeFileSync(junk, 'not a database');
    expect(() => stageRestore(dbPath, junk, 5_000)).toThrow(BackupInvalidError);
    expect(pendingRestore(dbPath)).toBeNull();
  });

  it("refuses a SQLite file without the app's tables", () => {
    const foreign = join(dir, 'foreign.sqlite');
    const db = new Database(foreign);
    db.exec('CREATE TABLE t (x)');
    db.close();
    expect(() => stageRestore(dbPath, foreign, 5_000)).toThrow(BackupInvalidError);
  });

  it('a staged restore replaces the DB at the next start and keeps the old one aside', async () => {
    const source = await backupWithOnlyA();
    stageRestore(dbPath, source, 5_000);
    expect(pendingRestore(dbPath)).toEqual({ name: backupFileName(1_000), stagedAtMs: 5_000 });

    handle.sqlite.close();
    const applied = applyStagedRestore(dbPath, 6_000);
    expect(applied).not.toBeNull();
    expect(secretIds(dbPath)).toEqual(['a']);
    expect(secretIds(applied!.keptAs)).toEqual(['a', 'b']);
    expect(pendingRestore(dbPath)).toBeNull();
    // Nothing staged: a second start is a no-op.
    expect(applyStagedRestore(dbPath, 7_000)).toBeNull();
  });

  it('a cancelled restore is not applied', async () => {
    const source = await backupWithOnlyA();
    stageRestore(dbPath, source, 5_000);
    expect(cancelRestore(dbPath)).toBe(true);
    expect(cancelRestore(dbPath)).toBe(false);
    handle.sqlite.close();
    expect(applyStagedRestore(dbPath, 6_000)).toBeNull();
    expect(secretIds(dbPath)).toEqual(['a', 'b']);
  });

  it('restoreNow swaps the file at once', async () => {
    const source = await backupWithOnlyA();
    handle.sqlite.close();
    const { keptAs } = restoreNow(dbPath, source, 6_000);
    expect(secretIds(dbPath)).toEqual(['a']);
    expect(existsSync(keptAs)).toBe(true);
  });
});

describe('the backup CLI', () => {
  async function run(args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBackupCli(args, {
      env: { DB_PATH: dbPath, AUTONOMY_BACKUP_DIR: backupDir },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      now: () => 9_000,
    });
    return { code, out, err };
  }

  it('restore swaps the DB file', async () => {
    const file = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    insertSecret(handle.sqlite, 'b');
    handle.sqlite.close();
    const { code, out } = await run(['restore', join(backupDir, file.name)]);
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Restored');
    expect(secretIds(dbPath)).toEqual(['a']);
  });

  it('restore takes a bare backup name from the backup directory', async () => {
    const file = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    insertSecret(handle.sqlite, 'b');
    handle.sqlite.close();
    expect((await run(['restore', file.name])).code).toBe(0);
    expect(secretIds(dbPath)).toEqual(['a']);
  });

  it('list prints the backups', async () => {
    const file = await createBackup(handle.sqlite, { dir: backupDir, retain: 5 }, 1_000);
    const { code, out } = await run(['list']);
    expect(code).toBe(0);
    expect(out.join('\n')).toContain(file.name);
  });

  it('backup writes a backup of the DB', async () => {
    const { code } = await run(['backup']);
    expect(code).toBe(0);
    expect(listBackups(backupDir).map((b) => b.name)).toEqual([backupFileName(9_000)]);
  });

  it('refuses a bad file and an unknown command', async () => {
    const junk = join(dir, 'junk.sqlite');
    writeFileSync(junk, 'nope');
    expect((await run(['restore', junk])).code).toBe(1);
    expect((await run(['frobnicate'])).code).toBe(2);
  });
});
