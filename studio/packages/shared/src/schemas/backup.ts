import { z } from 'zod';

/**
 * #1412 OR21 — backup and restore of the main SQLite database.
 *
 * A backup's file name is the only handle a client ever sends back, so its
 * shape is pinned here: `studio-` + a compact UTC stamp + `.sqlite`. The server
 * refuses any other name, which keeps a request from naming a file outside the
 * backup directory.
 */
export const BACKUP_NAME_PATTERN = /^studio-\d{8}T\d{6}\d{3}Z(?:-\d+)?\.sqlite$/;

export const BackupNameSchema = z.string().regex(BACKUP_NAME_PATTERN, 'not a backup file name');

export const BackupFileSchema = z.object({
  name: BackupNameSchema,
  sizeBytes: z.number().int().nonnegative(),
  /** When the backup was taken, epoch ms (from the file's own stamp). */
  createdAtMs: z.number().int().nonnegative(),
});

export type BackupFile = z.infer<typeof BackupFileSchema>;

export const BackupConfigSchema = z.object({
  /** Absolute path of the directory backups are written to. */
  dir: z.string().min(1),
  /** Hours between scheduled backups; `null` when scheduled backups are off. */
  intervalHours: z.number().int().positive().nullable(),
  /** How many of the newest backups are kept; older ones are deleted. */
  retain: z.number().int().positive(),
});

export type BackupConfig = z.infer<typeof BackupConfigSchema>;

/**
 * `GET /api/backups`. `pendingRestore` names the backup staged to replace the
 * database at the next start, or `null` when none is staged.
 */
export const BackupStatusSchema = z.object({
  config: BackupConfigSchema,
  backups: z.array(BackupFileSchema),
  pendingRestore: z.object({ name: z.string().min(1), stagedAtMs: z.number().int() }).nullable(),
});

export type BackupStatus = z.infer<typeof BackupStatusSchema>;
