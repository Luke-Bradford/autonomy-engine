import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { BackupNameSchema, type BackupFile, type BackupStatus } from '@autonomy-studio/shared';
import { BadRequestError, NotFoundError } from '../errors.js';
import {
  cancelRestore,
  listBackups,
  pendingRestore,
  stageRestore,
  type BackupSettings,
} from '../backup/backup.js';

export interface BackupRoutesOptions {
  dbPath: string;
  settings: BackupSettings;
  /** The app's one backup runner, shared with the schedule so two never overlap. */
  backupNow: () => Promise<BackupFile>;
}

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * #1412 OR21 — backup and restore of the main database.
 *
 * ## SECURITY
 *
 * Not owner-scoped, like `GET /api/settings`: a backup is a copy of the whole
 * HOST database, not a row belonging to a principal, and `auth/principal.ts`
 * supplies one fixed local principal. Binding `HOST=0.0.0.0` exposes these
 * routes as it exposes every other one; the operator's deployment decision.
 *
 * A client can only ever name a backup by its file name, and the name must
 * match `BACKUP_NAME_PATTERN` before it is joined to the backup directory, so
 * no request can reach a file outside it. Nothing here returns a backup's
 * contents.
 */
export function backupRoutes(fastify: FastifyInstance, opts: BackupRoutesOptions): void {
  const { dbPath, settings } = opts;

  // Reader: studio/README.md#Backup and restore (the Settings screen comes in a later slice; the API is the surface)
  fastify.get('/api/backups', () => {
    return {
      config: {
        dir: settings.dir,
        intervalHours: settings.intervalMs === 0 ? null : settings.intervalMs / MS_PER_HOUR,
        retain: settings.retain,
      },
      backups: listBackups(settings.dir),
      pendingRestore: pendingRestore(dbPath),
    } satisfies BackupStatus;
  });

  // Reader: studio/README.md#Backup and restore (back up now)
  fastify.post('/api/backups', async (_request, reply) => {
    reply.status(201).send(await opts.backupNow());
  });

  // Reader: studio/README.md#Backup and restore (stage a restore for the next start)
  fastify.post<{ Params: { name: string } }>('/api/backups/:name/restore', (request) => {
    const parsed = BackupNameSchema.safeParse(request.params.name);
    if (!parsed.success) throw new BadRequestError('not a backup file name');
    const source = join(settings.dir, parsed.data);
    if (!existsSync(source)) throw new NotFoundError('backup', parsed.data);
    stageRestore(dbPath, source);
    return { pendingRestore: pendingRestore(dbPath) };
  });

  // Reader: studio/README.md#Backup and restore (cancel a staged restore)
  fastify.delete('/api/backups/restore', (_request, reply) => {
    cancelRestore(dbPath);
    reply.status(204).send();
  });
}
