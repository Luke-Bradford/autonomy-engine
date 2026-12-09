import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers';
import {
  CATALOG_VERSION,
  type NewPipelineVersion,
  type Node,
  type StorageEventConfig,
  type Trigger,
} from '@autonomy-studio/shared';
import { createConnectorRegistry } from '../../connectors/registry.js';
import { cleanupTempRoots, tempRoot } from '../../connectors/__tests__/temp-roots.js';
import { storageEventObjects } from '../../db/schema.js';
import { createConnection, deleteConnection } from '../../repo/connections.js';
import { createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion } from '../../repo/pipeline-versions.js';
import { armWakeup, getWakeup, listPendingWakeups } from '../../repo/scheduled-wakeups.js';
import { createTrigger, getTrigger, updateTrigger } from '../../repo/triggers.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import type { Db } from '../../repo/types.js';
import type { FireContext } from '../../run/launcher.js';
import type { Supervisor } from '../../workers/process-supervisor.js';
import { STUB_SAVE_CATALOG } from '../../__tests__/stub-catalog.js';
import { createAlarmClock } from '../alarms.js';
import {
  createStorageEventService,
  STORAGE_POLL_KIND,
  storageEventEpoch,
  type ListFolder,
  type StorageEventService,
} from '../storage-event.js';
import { createAdapterFolderLister } from '../storage-event-listing.js';
import { silentLog } from './testLog.js';

/**
 * #1408 OR17 — the storage-event trigger, against a real DB, real
 * `scheduled_wakeups` rows and a real file system connection listed through
 * its own Get metadata. Nothing is mocked but the launcher (the run-spawning
 * seam, recorded) and the clock.
 */

const noopSupervisor: Supervisor = {
  spawnSupervised: () => {
    throw new Error('no subprocess in these tests');
  },
  reapAllSupervised: () => Promise.resolve(),
};

let KEY: Uint8Array;
beforeAll(async () => {
  await sodium.ready;
  KEY = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
});

let root: string;
beforeEach(async () => {
  root = tempRoot('storage-event-');
  await mkdir(join(root, 'inbox'));
});
afterEach(cleanupTempRoots);

const NOW = Date.parse('2026-11-30T12:00:00.000Z');

function seedVersion(db: Db): string {
  const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
  const node: Node = { id: 'a', type: 'test_activity', config: {}, position: { x: 0, y: 0 } };
  const input: NewPipelineVersion = {
    pipelineId: pipeline.id,
    params: [],
    outputs: [],
    nodes: [node],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
  return createPipelineVersion(db, input, { catalog: STUB_SAVE_CATALOG }).id;
}

interface Harness {
  db: Db;
  trigger: Trigger;
  connectionId: string;
  fires: { trigger: Trigger; fc: FireContext | undefined }[];
  service: StorageEventService;
}

function harness(
  watch: Partial<StorageEventConfig> = {},
  opts: { listFolder?: ListFolder; runWindows?: Trigger['runWindows'] } = {},
): Harness {
  const { db } = freshDb();
  const connection = createConnection(db, {
    ownerId: 'local',
    name: 'Drop folder',
    kind: 'fs',
    config: { roots: [root] },
    secretRef: null,
  });
  const trigger = createTrigger(db, {
    ownerId: 'local',
    name: 'On arrival',
    pipelineVersionId: seedVersion(db),
    params: {},
    mode: 'storage_event',
    schedule: null,
    webhook: null,
    storageEvent: {
      connectionId: connection.id,
      folderPath: 'inbox',
      fileName: '*',
      recursive: false,
      pollSeconds: 30,
      ...watch,
    },
    concurrency: { policy: 'parallel', max: 10 },
    runWindows: opts.runWindows ?? null,
    enabled: true,
  });
  const fires: Harness['fires'] = [];
  let seq = 0;
  const service = createStorageEventService({
    db,
    arm: (input) => armWakeup(db, input),
    launcher: {
      fire: (t, fc) => {
        fires.push({ trigger: t, fc });
        return { outcome: 'started', runId: `run_${++seq}` };
      },
    },
    listFolder:
      opts.listFolder ??
      createAdapterFolderLister({
        db,
        registry: createConnectorRegistry({ supervisor: noopSupervisor }),
        masterKey: KEY,
      }),
    log: silentLog(),
    now: () => NOW,
  });
  return { db, trigger, connectionId: connection.id, fires, service };
}

const firedNames = (h: Harness): unknown[] =>
  h.fires.map((f) => (f.fc?.body as { fileName?: unknown } | undefined)?.fileName);

describe('storage event poll on a file system connection (#1408 OR17)', () => {
  it('takes a baseline first, then fires once for a new file, then nothing', async () => {
    await writeFile(join(root, 'inbox', 'old.csv'), 'old');
    const h = harness();

    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'baseline', files: 1 });
    expect(h.fires).toHaveLength(0);

    await writeFile(join(root, 'inbox', 'a.csv'), 'id\n1\n');
    expect(await h.service.poll(h.trigger.id)).toEqual({
      kind: 'polled',
      fired: ['a.csv'],
      removed: 0,
    });
    expect(h.fires).toHaveLength(1);
    expect(h.fires[0]!.fc).toMatchObject({
      fireKind: 'storage_event',
      body: { folderPath: 'inbox', fileName: 'a.csv', path: 'inbox/a.csv', size: 5 },
    });
    expect(typeof (h.fires[0]!.fc?.body as { lastModified?: unknown }).lastModified).toBe('string');

    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'polled', fired: [], removed: 0 });
    expect(h.fires).toHaveLength(1);
  });

  it('fires again for an overwrite, and for a file that is removed and comes back', async () => {
    const h = harness();
    await h.service.poll(h.trigger.id);
    await writeFile(join(root, 'inbox', 'a.csv'), 'one');
    await h.service.poll(h.trigger.id);

    await writeFile(join(root, 'inbox', 'a.csv'), 'one, longer');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['a.csv'] });

    await rm(join(root, 'inbox', 'a.csv'));
    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'polled', fired: [], removed: 1 });
    await writeFile(join(root, 'inbox', 'a.csv'), 'one, longer');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['a.csv'] });
    expect(h.fires).toHaveLength(3);
  });

  it('fires only for names the wildcard matches', async () => {
    const h = harness({ fileName: '*.csv' });
    await h.service.poll(h.trigger.id);
    await writeFile(join(root, 'inbox', 'b.txt'), 'b');
    await writeFile(join(root, 'inbox', 'c.csv'), 'c');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['c.csv'] });
  });

  it('with subfolders, names the file and the folder it arrived in', async () => {
    const h = harness({ recursive: true });
    await h.service.poll(h.trigger.id);
    await mkdir(join(root, 'inbox', '2026'));
    await writeFile(join(root, 'inbox', '2026', 'd.csv'), 'd');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['2026/d.csv'] });
    expect(h.fires[0]!.fc?.body).toMatchObject({
      folderPath: 'inbox/2026',
      fileName: 'd.csv',
      path: 'inbox/2026/d.csv',
    });
  });

  it('a folder that does not exist yet lists as empty and fires when it fills', async () => {
    const h = harness({ folderPath: 'later' });
    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'baseline', files: 0 });
    await mkdir(join(root, 'later'));
    await writeFile(join(root, 'later', 'e.csv'), 'e');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['e.csv'] });
  });

  it('does not fire a file twice when the seen row was lost after its fire', async () => {
    const h = harness();
    await h.service.poll(h.trigger.id);
    await writeFile(join(root, 'inbox', 'a.csv'), 'a');
    await h.service.poll(h.trigger.id);
    // A crash between the fire and the seen row: the row never landed.
    h.db
      .delete(storageEventObjects)
      .where(
        and(eq(storageEventObjects.triggerId, h.trigger.id), eq(storageEventObjects.path, 'a.csv')),
      )
      .run();
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['a.csv'] });
    // The ledger answered `duplicate`: the launcher was reached once.
    expect(h.fires).toHaveLength(1);
  });

  it('skips a poll while its run window is closed, recording nothing', async () => {
    // 12:00 UTC is outside 22:00-02:00.
    const h = harness({}, { runWindows: [{ start: '22:00', end: '02:00' }] });
    expect(await h.service.poll(h.trigger.id)).toEqual({
      kind: 'skipped',
      reason: 'outside_run_window',
    });
  });

  it('reports a listing that fails, and fires nothing', async () => {
    const h = harness();
    await h.service.poll(h.trigger.id);
    deleteConnection(h.db, h.connectionId);
    const outcome = await h.service.poll(h.trigger.id);
    expect(outcome).toMatchObject({ kind: 'list_failed' });
    expect(h.fires).toHaveLength(0);
  });

  it('never runs two polls of one trigger at once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness(
      {},
      {
        listFolder: async () => {
          await gate;
          return { ok: true, files: [] };
        },
      },
    );
    const first = h.service.poll(h.trigger.id);
    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'skipped', reason: 'in_flight' });
    release();
    expect(await first).toEqual({ kind: 'baseline', files: 0 });
  });
});

describe('storage poll chain (#1408 OR17)', () => {
  const pendingPolls = (db: Db) =>
    listPendingWakeups(db).filter((row) => row.kind === STORAGE_POLL_KIND);

  it('sync seeds one poll due now, and is idempotent', () => {
    const h = harness();
    h.service.sync();
    h.service.sync();
    const rows = pendingPolls(h.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dueAt).toBe(NOW);
    expect(rows[0]!.ref).toEqual({
      triggerId: h.trigger.id,
      epoch: storageEventEpoch(h.trigger.storageEvent!),
    });
  });

  it('a delivered poll arms the next one poll interval later and polls after commit', async () => {
    const h = harness();
    h.service.sync();
    let now = NOW;
    const clock = createAlarmClock({
      db: h.db,
      handlers: [h.service.handler],
      log: silentLog(),
      now: () => now,
    });
    clock.tick();
    await h.service.idle();
    const rows = pendingPolls(h.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dueAt).toBe(NOW + 30_000);

    await writeFile(join(root, 'inbox', 'a.csv'), 'a');
    now = NOW + 30_000;
    clock.tick();
    await h.service.idle();
    expect(firedNames(h)).toEqual(['a.csv']);
  });

  it('disabling the trigger drops its pending poll, and a stale delivery is suppressed', () => {
    const h = harness();
    h.service.sync();
    const [row] = pendingPolls(h.db);
    updateTrigger(h.db, h.trigger.id, { enabled: false });
    // Driven directly, not through the clock, so the reason (which the clock
    // only debug-logs) is assertable.
    const result = h.service.handler.fire(
      row!,
      { scheduledFor: NOW, firedAt: NOW, latenessMs: 0 },
      h.db,
    );
    expect(result).toEqual({ status: 'suppressed', reason: 'trigger_not_pollable' });
    // No next poll armed.
    expect(pendingPolls(h.db).filter((r) => r.id !== row!.id)).toHaveLength(0);
    h.service.sync();
    expect(pendingPolls(h.db)).toHaveLength(0);
    expect(getWakeup(h.db, row!.id)).toBeNull();
  });

  it('a delivery armed for an older watch is suppressed as stale', () => {
    const h = harness();
    const row = armWakeup(h.db, {
      kind: STORAGE_POLL_KIND,
      ref: { triggerId: h.trigger.id, epoch: 'an-older-watch' },
      dueAt: NOW,
      discriminator: `poll-${NOW}`,
    });
    const result = h.service.handler.fire(
      row,
      { scheduledFor: NOW, firedAt: NOW, latenessMs: 0 },
      h.db,
    );
    expect(result).toEqual({ status: 'suppressed', reason: 'ref_stale' });
  });

  it('editing the watch drops the old chain and takes a new baseline', async () => {
    await writeFile(join(root, 'inbox', 'a.csv'), 'a');
    const h = harness();
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ kind: 'baseline' });
    h.service.sync();
    const [oldRow] = pendingPolls(h.db);

    await mkdir(join(root, 'other'));
    await writeFile(join(root, 'other', 'b.csv'), 'b');
    const edited = updateTrigger(h.db, h.trigger.id, {
      storageEvent: { ...h.trigger.storageEvent!, folderPath: 'other' },
    })!;
    h.service.sync();
    const rows = pendingPolls(h.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(oldRow!.id);
    expect(rows[0]!.ref).toMatchObject({ epoch: storageEventEpoch(edited.storageEvent!) });

    // b.csv was already there when the watch moved: the new epoch's baseline.
    expect(await h.service.poll(h.trigger.id)).toEqual({ kind: 'baseline', files: 1 });
    expect(h.fires).toHaveLength(0);
  });

  it('a poll interval edit keeps the files already seen', async () => {
    const h = harness();
    await h.service.poll(h.trigger.id);
    updateTrigger(h.db, h.trigger.id, {
      storageEvent: { ...h.trigger.storageEvent!, pollSeconds: 300 },
    });
    expect(storageEventEpoch(getTrigger(h.db, h.trigger.id)!.storageEvent!)).toBe(
      storageEventEpoch(h.trigger.storageEvent!),
    );
    await writeFile(join(root, 'inbox', 'a.csv'), 'a');
    expect(await h.service.poll(h.trigger.id)).toMatchObject({ fired: ['a.csv'] });
  });
});
