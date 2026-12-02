import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDb } from '../../db/client.js';
import {
  SecretDecryptionError,
  decrypt,
  encrypt,
  resolveMasterKey,
} from '../../secrets/secrets.js';
import { createBackup, restoreNow } from '../backup.js';

/**
 * #793 — a backup is only worth having if it restores into a machine that has
 * nothing but the backup file and the separately kept master key.
 */
function readCiphertext(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.prepare('SELECT ciphertext FROM secrets WHERE id = ?').get('s1') as {
        ciphertext: string;
      }
    ).ciphertext;
  } finally {
    db.close();
  }
}

async function oldInstall(): Promise<{ backupPath: string; keyFile: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'studio-793-old-'));
  const keyFile = join(dir, 'secrets', 'master.key');
  const { key } = await resolveMasterKey({ AUTONOMY_MASTER_KEY_FILE: keyFile });
  const handle = openDb(join(dir, 'app.sqlite'));
  handle.sqlite
    .prepare(
      'INSERT INTO secrets (id, ref, ciphertext, owner_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('s1', 'ref-s1', await encrypt('hunter2', key), 'local', 's1', 1);
  const file = await createBackup(handle.sqlite, { dir: join(dir, 'backups'), retain: 3 });
  handle.sqlite.close();
  return { backupPath: join(dir, 'backups', file.name), keyFile };
}

describe('restore into a clean install', () => {
  it('restores the backup into an empty data dir and its secret decrypts with the original key', async () => {
    const { backupPath, keyFile } = await oldInstall();

    const fresh = mkdtempSync(join(tmpdir(), 'studio-793-new-'));
    const dbPath = join(fresh, 'app.sqlite');
    expect(existsSync(dbPath)).toBe(false);
    restoreNow(dbPath, backupPath);

    const { key, source } = await resolveMasterKey({ AUTONOMY_MASTER_KEY_FILE: keyFile });
    expect(source).toBe('file');
    expect(await decrypt(readCiphertext(dbPath), key)).toBe('hunter2');
  });

  it('does not decrypt with a different key, so the key really is separate', async () => {
    const { backupPath } = await oldInstall();
    const fresh = mkdtempSync(join(tmpdir(), 'studio-793-new-'));
    const dbPath = join(fresh, 'app.sqlite');
    restoreNow(dbPath, backupPath);

    const { key } = await resolveMasterKey({
      AUTONOMY_MASTER_KEY_FILE: join(fresh, 'secrets', 'master.key'),
    });
    await expect(decrypt(readCiphertext(dbPath), key)).rejects.toBeInstanceOf(
      SecretDecryptionError,
    );
  });
});
