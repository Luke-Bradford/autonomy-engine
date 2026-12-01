/**
 * #1412 OR21 — backup and restore of the main SQLite database.
 *
 * ## What a backup holds
 *
 * One file: an online copy of the database taken with SQLite's backup API
 * (better-sqlite3 `.backup()`), which is safe while the server keeps writing.
 * The encrypted secret store is the `secrets` table, so every backup carries
 * it — as ciphertext. The master key that decrypts it is deliberately NOT
 * copied beside it: a backup holding both the ciphertext and its key would undo
 * the encryption for anyone who can read the backup directory. The operator
 * backs the key up separately (the README says so; `GET /api/settings` names
 * the key file).
 *
 * ## Why restore is staged
 *
 * The running server holds the database open, so it cannot swap the file under
 * itself. `stageRestore` checks the backup and copies it to `<db>.restore`;
 * `applyStagedRestore` runs at the next start, before the database opens, and
 * moves the current file aside to `<db>.pre-restore-<stamp>` rather than
 * deleting it. The CLI's `restoreNow` does the same swap at once, for a server
 * that is stopped.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { BACKUP_NAME_PATTERN, type BackupFile } from '@autonomy-studio/shared';
import { BadRequestError } from '../errors.js';
import { MIGRATIONS_DIR } from '../db/migrate.js';

export const DEFAULT_BACKUP_INTERVAL_HOURS = 24;
export const DEFAULT_BACKUP_RETAIN = 7;
const MS_PER_HOUR = 60 * 60 * 1000;
/**
 * `setInterval` holds its delay in a signed 32-bit int; anything longer fires
 * at once, over and over. 596 hours is the most that fits.
 */
export const MAX_BACKUP_INTERVAL_HOURS = Math.floor((2 ** 31 - 1) / MS_PER_HOUR);

/** Tables a file must have to count as this app's database. */
const REQUIRED_TABLES = ['__migrations', 'app_meta', 'secrets'] as const;

export interface BackupSettings {
  /** Absolute directory backups are written to. */
  dir: string;
  /** Milliseconds between scheduled backups; 0 = no schedule. */
  intervalMs: number;
  /** How many of the newest backups are kept. */
  retain: number;
}

/**
 * A file offered for restore is not a database this build can run on. Extends
 * `BadRequestError` so a route surfaces it as a 400; the message names no path
 * and echoes no input.
 */
export class BackupInvalidError extends BadRequestError {
  constructor(message: string) {
    super(message);
    this.name = 'BackupInvalidError';
  }
}

function envInteger(
  env: Record<string, string | undefined>,
  name: string,
  opts: { min: number; max?: number; defaultValue: number; expected: string },
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return opts.defaultValue;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < opts.min || (opts.max !== undefined && n > opts.max)) {
    throw new Error(`Invalid ${name} "${raw}" — must be ${opts.expected}`);
  }
  return n;
}

/**
 * Reads `AUTONOMY_BACKUP_DIR`, `AUTONOMY_BACKUP_INTERVAL_HOURS` and
 * `AUTONOMY_BACKUP_RETAIN`. A bad value throws naming the variable, so the
 * server refuses to start rather than silently not backing up.
 */
export function resolveBackupConfig(
  env: Record<string, string | undefined>,
  dbPath: string,
): BackupSettings {
  const rawDir = env.AUTONOMY_BACKUP_DIR?.trim();
  const dir = resolve(rawDir ? rawDir : join(dirname(dbPath), 'backups'));
  const hours = envInteger(env, 'AUTONOMY_BACKUP_INTERVAL_HOURS', {
    min: 0,
    max: MAX_BACKUP_INTERVAL_HOURS,
    defaultValue: DEFAULT_BACKUP_INTERVAL_HOURS,
    expected: `a whole number of hours from 0 to ${MAX_BACKUP_INTERVAL_HOURS} (0 turns scheduled backups off)`,
  });
  const retain = envInteger(env, 'AUTONOMY_BACKUP_RETAIN', {
    min: 1,
    defaultValue: DEFAULT_BACKUP_RETAIN,
    expected: 'a whole number of backups to keep, at least 1',
  });
  return { dir, intervalMs: hours * MS_PER_HOUR, retain };
}

/** `studio-20261201T083005042Z.sqlite` for 2026-12-01 08:30:05.042 UTC. */
export function backupFileName(atMs: number): string {
  return `studio-${new Date(atMs).toISOString().replace(/[-:.]/g, '')}.sqlite`;
}

function stampOf(name: string): number | null {
  const m = /^studio-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

/** The backups in `dir`, newest first. Files that are not backups are ignored. */
export function listBackups(dir: string): BackupFile[] {
  if (!existsSync(dir)) return [];
  const files: BackupFile[] = [];
  for (const name of readdirSync(dir)) {
    if (!BACKUP_NAME_PATTERN.test(name)) continue;
    const createdAtMs = stampOf(name);
    if (createdAtMs === null) continue;
    files.push({ name, sizeBytes: statSync(join(dir, name)).size, createdAtMs });
  }
  return files.sort(
    (a, b) =>
      b.createdAtMs - a.createdAtMs || b.name.localeCompare(a.name, 'en', { numeric: true }),
  );
}

/** Deletes all but the newest `retain` backups; returns the names deleted. */
export function pruneBackups(dir: string, retain: number): string[] {
  const stale = listBackups(dir).slice(retain);
  for (const file of stale) rmSync(join(dir, file.name), { force: true });
  return stale.map((f) => f.name);
}

/**
 * Takes an online backup of `sqlite` into `dir`, then prunes to `retain`.
 * Written under a temporary name and renamed when complete, so a crash midway
 * never leaves a half-written file that looks like a backup.
 */
export async function createBackup(
  sqlite: Database.Database,
  opts: { dir: string; retain: number },
  now: number = Date.now(),
): Promise<BackupFile> {
  mkdirSync(opts.dir, { recursive: true });
  let name = backupFileName(now);
  for (let n = 1; existsSync(join(opts.dir, name)); n += 1) {
    name = backupFileName(now).replace(/\.sqlite$/, `-${n}.sqlite`);
  }
  const target = join(opts.dir, name);
  const partial = join(opts.dir, `.${name}.partial`);
  try {
    await sqlite.backup(partial);
    renameSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
  pruneBackups(opts.dir, opts.retain);
  return { name, sizeBytes: statSync(target).size, createdAtMs: now };
}

/**
 * Throws `BackupInvalidError` unless `path` is an intact SQLite file with this
 * app's tables and no migration this build does not know (a backup from a
 * newer version would start against a schema the code was not written for).
 */
export function validateBackupFile(path: string): void {
  let db: Database.Database;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
  } catch {
    throw new BackupInvalidError('the backup file could not be opened');
  }
  try {
    let check: unknown;
    try {
      check = db.pragma('quick_check', { simple: true });
    } catch {
      throw new BackupInvalidError('the file is not a SQLite database');
    }
    if (check !== 'ok') throw new BackupInvalidError('the backup file is damaged');
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((r) => r.name),
    );
    if (!REQUIRED_TABLES.every((t) => tables.has(t))) {
      throw new BackupInvalidError('the file is not a Studio database');
    }
    const known = new Set(readdirSync(MIGRATIONS_DIR));
    const applied = (db.prepare('SELECT name FROM __migrations').all() as { name: string }[]).map(
      (r) => r.name,
    );
    if (applied.some((m) => !known.has(m))) {
      throw new BackupInvalidError('the backup is from a newer version of Studio');
    }
  } finally {
    db.close();
  }
}

const stagedPath = (dbPath: string): string => `${dbPath}.restore`;
const markerPath = (dbPath: string): string => `${dbPath}.restore.json`;

export interface PendingRestore {
  name: string;
  stagedAtMs: number;
}

/** The restore staged for the next start, or `null`. */
export function pendingRestore(dbPath: string): PendingRestore | null {
  if (!existsSync(markerPath(dbPath)) || !existsSync(stagedPath(dbPath))) return null;
  try {
    const parsed = JSON.parse(readFileSync(markerPath(dbPath), 'utf8')) as Partial<PendingRestore>;
    if (typeof parsed.name !== 'string' || typeof parsed.stagedAtMs !== 'number') return null;
    return { name: parsed.name, stagedAtMs: parsed.stagedAtMs };
  } catch {
    return null;
  }
}

/**
 * Checks `source` and stages it to replace the database at the next start. The
 * copy is written before the marker, so a crash in between leaves nothing
 * staged rather than a marker pointing at half a file.
 */
export function stageRestore(dbPath: string, source: string, now: number = Date.now()): void {
  validateBackupFile(source);
  cancelRestore(dbPath);
  const tmp = `${stagedPath(dbPath)}.partial`;
  copyFileSync(source, tmp);
  renameSync(tmp, stagedPath(dbPath));
  writeFileSync(
    markerPath(dbPath),
    JSON.stringify({ name: basename(source), stagedAtMs: now } satisfies PendingRestore),
  );
}

/** Removes a staged restore; `false` when none was staged. */
export function cancelRestore(dbPath: string): boolean {
  const had = existsSync(markerPath(dbPath)) || existsSync(stagedPath(dbPath));
  rmSync(markerPath(dbPath), { force: true });
  rmSync(stagedPath(dbPath), { force: true });
  return had;
}

/** Moves the live DB (and its WAL/SHM side files) aside, then puts `replacement` in its place. */
function swapIn(dbPath: string, replacement: string, now: number): { keptAs: string } {
  const keptAs = `${dbPath}.pre-restore-${backupFileName(now).replace(/^studio-|\.sqlite$/g, '')}`;
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, keptAs + suffix);
  }
  renameSync(replacement, dbPath);
  return { keptAs };
}

/**
 * Run at start, before the database opens: applies a staged restore if there is
 * one. The staged copy is checked again, since it sat on disk between staging
 * and now. `null` when nothing was staged.
 */
export function applyStagedRestore(
  dbPath: string,
  now: number = Date.now(),
): { restoredFrom: string; keptAs: string } | null {
  const pending = pendingRestore(dbPath);
  if (pending === null) {
    cancelRestore(dbPath);
    return null;
  }
  validateBackupFile(stagedPath(dbPath));
  const { keptAs } = swapIn(dbPath, stagedPath(dbPath), now);
  rmSync(markerPath(dbPath), { force: true });
  return { restoredFrom: pending.name, keptAs };
}

/** Restores `source` over the database immediately. The server must be stopped. */
export function restoreNow(
  dbPath: string,
  source: string,
  now: number = Date.now(),
): { keptAs: string } {
  validateBackupFile(source);
  const tmp = `${dbPath}.restore-now.partial`;
  copyFileSync(source, tmp);
  try {
    return swapIn(dbPath, tmp, now);
  } finally {
    rmSync(tmp, { force: true });
  }
}
