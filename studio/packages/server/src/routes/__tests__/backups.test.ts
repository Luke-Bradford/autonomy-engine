import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BackupFileSchema, BackupStatusSchema } from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { listBackups } from '../../backup/backup.js';
import { until } from '../../__tests__/poll-until.js';

/** #1412 OR21 — the backup routes, against a real app and a real database file. */
describe('/api/backups', () => {
  it('lists the configuration and, after POST, the new backup', async () => {
    const { app, tmpDir } = await buildTestAppWithContext({
      backupEnv: { AUTONOMY_BACKUP_RETAIN: '3' },
    });
    try {
      const empty = BackupStatusSchema.parse((await app.inject('/api/backups')).json());
      expect(empty).toEqual({
        config: { dir: join(tmpDir, 'backups'), intervalHours: 24, retain: 3 },
        backups: [],
        pendingRestore: null,
      });

      const created = await app.inject({ method: 'POST', url: '/api/backups' });
      expect(created.statusCode).toBe(201);
      const file = BackupFileSchema.parse(created.json());
      expect(existsSync(join(tmpDir, 'backups', file.name))).toBe(true);

      const after = BackupStatusSchema.parse((await app.inject('/api/backups')).json());
      expect(after.backups.map((b) => b.name)).toEqual([file.name]);
    } finally {
      await app.close();
    }
  });

  it.each(['..%2Fapp.sqlite', 'test.sqlite', 'studio-x.sqlite'])(
    'refuses to restore %s, which is not a backup name',
    async (name) => {
      const { app } = await buildTestAppWithContext();
      try {
        const res = await app.inject({ method: 'POST', url: `/api/backups/${name}/restore` });
        expect(res.statusCode).toBe(400);
      } finally {
        await app.close();
      }
    },
  );

  it('404s a well-formed name with no such backup', async () => {
    const { app } = await buildTestAppWithContext();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/backups/studio-20260101T000000000Z.sqlite/restore',
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('a staged restore is applied when the app next starts on the same database', async () => {
    const first = await buildTestAppWithContext();
    const dbPath = join(first.tmpDir, 'test.sqlite');
    const backup = BackupFileSchema.parse(
      (await first.app.inject({ method: 'POST', url: '/api/backups' })).json(),
    );
    // A change made after the backup, which the restore must undo.
    const made = await first.app.inject({
      method: 'POST',
      url: '/api/global-params',
      payload: { name: 'after_backup', type: 'string', value: 'x' },
    });
    expect(made.statusCode).toBe(201);

    const staged = await first.app.inject({
      method: 'POST',
      url: `/api/backups/${backup.name}/restore`,
    });
    expect(staged.statusCode).toBe(200);
    const status = BackupStatusSchema.parse((await first.app.inject('/api/backups')).json());
    expect(status.pendingRestore?.name).toBe(backup.name);
    await first.app.close();

    const second = await buildTestAppWithContext({
      dbPath,
      masterKeyFile: join(first.tmpDir, 'master.key'),
    });
    try {
      const params = (await second.app.inject('/api/global-params')).json() as {
        items: { name: string }[];
      };
      expect(params.items.map((p) => p.name)).not.toContain('after_backup');
      const after = BackupStatusSchema.parse((await second.app.inject('/api/backups')).json());
      expect(after.pendingRestore).toBeNull();
    } finally {
      await second.app.close();
    }
  });

  it('DELETE /api/backups/restore cancels a staged restore', async () => {
    const { app } = await buildTestAppWithContext();
    try {
      const backup = BackupFileSchema.parse(
        (await app.inject({ method: 'POST', url: '/api/backups' })).json(),
      );
      await app.inject({ method: 'POST', url: `/api/backups/${backup.name}/restore` });
      const res = await app.inject({ method: 'DELETE', url: '/api/backups/restore' });
      expect(res.statusCode).toBe(204);
      const status = BackupStatusSchema.parse((await app.inject('/api/backups')).json());
      expect(status.pendingRestore).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('takes scheduled backups at the configured interval', async () => {
    const { app, tmpDir } = await buildTestAppWithContext({ backupIntervalMs: 50 });
    try {
      await until(() => listBackups(join(tmpDir, 'backups')).length >= 1, 'a scheduled backup');
    } finally {
      await app.close();
    }
  });

  it('refuses to start on a bad backup setting', async () => {
    await expect(
      buildTestAppWithContext({ backupEnv: { AUTONOMY_BACKUP_RETAIN: '0' } }),
    ).rejects.toThrow('AUTONOMY_BACKUP_RETAIN');
  });
});
