/**
 * #1412 OR21 — the backup command line, for an operator at the host:
 *
 *   node dist/backup/cli.js list
 *   node dist/backup/cli.js backup
 *   node dist/backup/cli.js restore <backup name or file>
 *
 * It reads the same `DB_PATH` and `AUTONOMY_BACKUP_*` variables as the server.
 * `restore` replaces the database file at once, so the server must be stopped
 * first; to restore while it runs, stage the restore from the API instead and
 * restart.
 */
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { BACKUP_NAME_PATTERN } from '@autonomy-studio/shared';
import { DEFAULT_DB_PATH } from '../db/client.js';
import {
  BackupInvalidError,
  createBackup,
  listBackups,
  pendingRestore,
  resolveBackupConfig,
  restoreNow,
} from './backup.js';

export interface BackupCliIo {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
}

const USAGE = 'usage: backup/cli.js list | backup | restore <backup name or file>';

/** Runs one command; resolves to the process exit code (0 ok, 1 failed, 2 usage). */
export async function runBackupCli(args: string[], io: BackupCliIo): Promise<number> {
  const dbPath = io.env.DB_PATH ?? DEFAULT_DB_PATH;
  let config;
  try {
    config = resolveBackupConfig(io.env, dbPath);
  } catch (err) {
    io.err((err as Error).message);
    return 1;
  }
  const [command, arg] = args;
  try {
    switch (command) {
      case 'list': {
        io.out(`Backups in ${config.dir} (keeping ${config.retain}):`);
        const files = listBackups(config.dir);
        if (files.length === 0) io.out('  none yet');
        for (const f of files) {
          io.out(`  ${f.name}  ${new Date(f.createdAtMs).toISOString()}  ${f.sizeBytes} bytes`);
        }
        const pending = pendingRestore(dbPath);
        if (pending) io.out(`Restore of ${pending.name} is staged for the next start.`);
        return 0;
      }
      case 'backup': {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
          const file = await createBackup(db, config, io.now());
          io.out(`Backed up ${dbPath} to ${join(config.dir, file.name)}.`);
        } finally {
          db.close();
        }
        return 0;
      }
      case 'restore': {
        if (arg === undefined) {
          io.err(USAGE);
          return 2;
        }
        // A bare backup name means "from the backup directory".
        const source = BACKUP_NAME_PATTERN.test(arg)
          ? join(config.dir, arg)
          : isAbsolute(arg)
            ? arg
            : resolve(arg);
        const { keptAs } = restoreNow(dbPath, source, io.now());
        io.out(`Restored ${source} into ${dbPath}. The previous database is kept at ${keptAs}.`);
        return 0;
      }
      default:
        io.err(USAGE);
        return 2;
    }
  } catch (err) {
    io.err(err instanceof BackupInvalidError ? `Refused: ${err.message}.` : String(err));
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runBackupCli(process.argv.slice(2), {
    env: process.env,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    now: () => Date.now(),
  }).then((code) => {
    process.exitCode = code;
  });
}
