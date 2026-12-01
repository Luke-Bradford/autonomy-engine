import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  canonicalStringify,
  isWithinRunWindows,
  type ArmWakeupInput,
  type ScheduledWakeup,
  type StorageEventConfig,
  type Trigger,
} from '@autonomy-studio/shared';
import { storageEventBaselines, storageEventObjects } from '../db/schema.js';
import { getParsedTrigger, listParsedTriggers } from '../repo/triggers.js';
import { armWakeup, deleteWakeup, listPendingWakeups } from '../repo/scheduled-wakeups.js';
import type { Db } from '../repo/types.js';
import { fireTriggerThroughLedger } from '../routes/fire-through-ledger.js';
import { SHUTDOWN_SKIP_REASON, type FireContext, type FireResult } from '../run/launcher.js';
import type { WakeupHandler } from './alarms.js';
import type { SchedulerLog } from './scheduler.js';

/**
 * #1408 OR17 — the STORAGE-EVENT trigger: a poll that fires one run for each
 * new or overwritten file under a folder of an `fs`, `s3` or `azure_blob`
 * connection (ADF's storage events trigger, by polling rather than a push).
 *
 * ## The chain
 *
 * One durable `storage_poll` wakeup per enabled `storage_event` trigger, on the
 * same S1 outbox and alarm clock as `schedule_tick`. `sync()` SEEDS a trigger
 * with no pending row and DELETES a row whose trigger is gone, disabled,
 * re-moded or re-pointed (the `scheduler.ts` reconciler's rules). The handler
 * re-reads the trigger, arms the NEXT poll in the clock's transaction, and
 * starts the poll after commit: listing a folder is network I/O and must not
 * hold the transaction.
 *
 * ## What fires
 *
 * The watch's `configEpoch` is the hash of what it watches (connection, folder,
 * file name, subfolders). The first poll under an epoch records the folder in
 * `storage_event_objects` and writes the `storage_event_baselines` row, firing
 * nothing, so files already there do not start runs. A later poll fires for a
 * path it has not seen, or one whose `version` (size and modified time)
 * changed, and drops the rows of paths that are gone, so a file that returns
 * fires again. Editing the watch starts a new epoch and a new baseline.
 *
 * ## At most one run per file version
 *
 * Each file fires through `fireTriggerThroughLedger` under the key
 * `storage:<epoch>:<path>:<version>` BEFORE its seen row is written. A crash
 * between the two leaves the file unseen, so the next poll offers it again, and
 * the ledger answers `duplicate` rather than firing it twice. A crash before the
 * fire loses nothing: the file is still unseen. The seen row, not the ledger,
 * is the lasting record (the ledger is pruned by age).
 *
 * A poll for a trigger already polling is skipped (`inFlight`), so a slow
 * listing never overlaps itself. A run window that is closed skips the poll
 * without recording anything, so a file that arrives while it is closed fires
 * when it opens.
 */

export const STORAGE_POLL_KIND = 'storage_poll';

export const StoragePollRefSchema = z.object({
  triggerId: z.string().min(1),
  epoch: z.string().min(1),
});
export type StoragePollRef = z.infer<typeof StoragePollRefSchema>;

/** A trigger with a watch to poll. */
export type PollableTrigger = Trigger & { storageEvent: StorageEventConfig };

export function isPollable(t: Trigger): t is PollableTrigger {
  return t.enabled && t.mode === 'storage_event' && t.storageEvent !== null;
}

/**
 * The watch's identity: what it looks at, not how often (a new interval keeps
 * the files already seen). Sixteen hex characters of a SHA-256, as the
 * tumbling window's config epoch.
 */
export function storageEventEpoch(cfg: StorageEventConfig): string {
  const identity = canonicalStringify({
    connectionId: cfg.connectionId,
    folderPath: cfg.folderPath,
    fileName: cfg.fileName,
    recursive: cfg.recursive,
  });
  return createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/** One file a listing found, `name` relative to the watched folder. */
export interface ListedFile {
  name: string;
  size: number | null;
  lastModified: string;
}

export type FolderListing = { ok: true; files: ListedFile[] } | { ok: false; error: string };

/** Lists a watch's folder. The production one runs the connection's own Get
 * metadata (`storage-event-listing.ts`); tests pass a fake or the real one. */
export type ListFolder = (trigger: PollableTrigger, signal: AbortSignal) => Promise<FolderListing>;

/** The run-spawning seam (a lazy closure over the app's launcher). */
export interface StorageEventLauncher {
  fire(trigger: Trigger, fireContext?: FireContext): FireResult;
}

export interface StorageEventDeps {
  db: Db;
  arm: (input: ArmWakeupInput) => ScheduledWakeup;
  launcher: StorageEventLauncher;
  listFolder: ListFolder;
  log: SchedulerLog;
  now?: () => number;
}

/** What one poll did, for the log and for tests. */
export type PollOutcome =
  | { kind: 'skipped'; reason: string }
  | { kind: 'list_failed'; error: string }
  | { kind: 'baseline'; files: number }
  | { kind: 'polled'; fired: string[]; removed: number };

export interface StorageEventService {
  handler: WakeupHandler;
  sync(): void;
  stop(): void;
  /** Poll one trigger now. The handler's `afterCommit` calls this. */
  poll(triggerId: string): Promise<PollOutcome>;
  /** Settles when every poll in flight has. For shutdown and tests. */
  idle(): Promise<void>;
}

const versionOf = (file: ListedFile): string => `${file.size ?? ''}:${file.lastModified}`;

/** The folder a file sits in and its own name, as ADF's `triggerBody()`. */
export function fileBody(cfg: StorageEventConfig, file: ListedFile): Record<string, unknown> {
  const folder = cfg.folderPath.replace(/[/\\]+$/, '');
  const slash = file.name.lastIndexOf('/');
  const fileName = slash === -1 ? file.name : file.name.slice(slash + 1);
  const folderPath = slash === -1 ? folder : `${folder}/${file.name.slice(0, slash)}`;
  return {
    folderPath,
    fileName,
    path: `${folderPath}/${fileName}`,
    size: file.size,
    lastModified: file.lastModified,
  };
}

function nextPollRef(trigger: PollableTrigger): StoragePollRef {
  return { triggerId: trigger.id, epoch: storageEventEpoch(trigger.storageEvent) };
}

function pollWakeup(trigger: PollableTrigger, from: number): ArmWakeupInput {
  const dueAt = from + trigger.storageEvent.pollSeconds * 1000;
  return {
    kind: STORAGE_POLL_KIND,
    ref: nextPollRef(trigger),
    dueAt,
    discriminator: `poll-${dueAt}`,
  };
}

export function createStorageEventService(deps: StorageEventDeps): StorageEventService {
  const { db, launcher, listFolder, log } = deps;
  const now = deps.now ?? (() => Date.now());
  let stopped = false;
  const abort = new AbortController();
  const inFlight = new Map<string, Promise<PollOutcome>>();

  function readPollable(triggerId: string): PollableTrigger | string {
    const read = getParsedTrigger(db, triggerId);
    if (read.status === 'unparseable') return 'trigger_unparseable';
    if (read.status === 'missing' || !isPollable(read.trigger)) return 'trigger_not_pollable';
    if (read.trigger.pipelineVersionId === null) return 'trigger_unbound';
    return read.trigger;
  }

  const handler: WakeupHandler = {
    kind: STORAGE_POLL_KIND,
    refSchema: StoragePollRefSchema,
    fire(row, delivery, tx) {
      const ref = StoragePollRefSchema.parse(row.ref);
      const read = getParsedTrigger(tx, ref.triggerId);
      if (read.status === 'unparseable') {
        log.warn(
          { triggerId: ref.triggerId, err: read.error },
          'storage poll: trigger row unparseable — settling the chain (sync() re-seeds after repair)',
        );
        return { status: 'suppressed', reason: 'trigger_unparseable' };
      }
      const trigger = read.status === 'found' ? read.trigger : null;
      // Terminal: `sync()` seeds a new chain if one is warranted.
      if (trigger === null || !isPollable(trigger)) {
        return { status: 'suppressed', reason: 'trigger_not_pollable' };
      }
      if (trigger.pipelineVersionId === null) {
        return { status: 'suppressed', reason: 'trigger_unbound' };
      }
      if (storageEventEpoch(trigger.storageEvent) !== ref.epoch) {
        return { status: 'suppressed', reason: 'ref_stale' };
      }
      // Continue the chain in-tx, before the poll, so a failed or slow poll
      // never stops it.
      armWakeup(tx, pollWakeup(trigger, delivery.firedAt));
      return { status: 'fired', afterCommit: () => poll(trigger.id).then(() => undefined) };
    },
  };

  function poll(triggerId: string): Promise<PollOutcome> {
    const running = inFlight.get(triggerId);
    if (running !== undefined) return Promise.resolve({ kind: 'skipped', reason: 'in_flight' });
    const started = pollOnce(triggerId).finally(() => inFlight.delete(triggerId));
    inFlight.set(triggerId, started);
    return started;
  }

  async function pollOnce(triggerId: string): Promise<PollOutcome> {
    if (stopped) return { kind: 'skipped', reason: 'stopped' };
    const before = readPollable(triggerId);
    if (typeof before === 'string') return { kind: 'skipped', reason: before };
    if (!isWithinRunWindows(before.runWindows, new Date(now()))) {
      return { kind: 'skipped', reason: 'outside_run_window' };
    }
    const epoch = storageEventEpoch(before.storageEvent);

    let listing: FolderListing;
    try {
      listing = await listFolder(before, abort.signal);
    } catch (err) {
      listing = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!listing.ok) {
      log.warn({ triggerId, error: listing.error }, 'storage poll: could not list the folder');
      return { kind: 'list_failed', error: listing.error };
    }

    // Re-read after the await: the watch may have changed while listing, and
    // a listing of the old folder must not be recorded under the new epoch.
    const trigger = readPollable(triggerId);
    if (typeof trigger === 'string') return { kind: 'skipped', reason: trigger };
    if (storageEventEpoch(trigger.storageEvent) !== epoch) {
      return { kind: 'skipped', reason: 'ref_stale' };
    }
    const at = now();
    const listed = new Map(listing.files.map((f) => [f.name, f]));

    const baselined =
      db
        .select()
        .from(storageEventBaselines)
        .where(
          and(
            eq(storageEventBaselines.triggerId, triggerId),
            eq(storageEventBaselines.configEpoch, epoch),
          ),
        )
        .get() !== undefined;
    if (!baselined) {
      db.transaction((tx) => {
        for (const file of listed.values()) {
          tx.insert(storageEventObjects)
            .values({
              triggerId,
              configEpoch: epoch,
              path: file.name,
              version: versionOf(file),
              seenAt: at,
            })
            .onConflictDoNothing()
            .run();
        }
        tx.insert(storageEventBaselines)
          .values({ triggerId, configEpoch: epoch, takenAt: at })
          .onConflictDoNothing()
          .run();
      });
      return { kind: 'baseline', files: listed.size };
    }

    const seen = new Map(
      db
        .select({ path: storageEventObjects.path, version: storageEventObjects.version })
        .from(storageEventObjects)
        .where(
          and(
            eq(storageEventObjects.triggerId, triggerId),
            eq(storageEventObjects.configEpoch, epoch),
          ),
        )
        .all()
        .map((r) => [r.path, r.version]),
    );

    const gone = [...seen.keys()].filter((path) => !listed.has(path));
    if (gone.length > 0) {
      db.transaction((tx) => {
        for (const path of gone) {
          tx.delete(storageEventObjects)
            .where(
              and(
                eq(storageEventObjects.triggerId, triggerId),
                eq(storageEventObjects.configEpoch, epoch),
                eq(storageEventObjects.path, path),
              ),
            )
            .run();
        }
      });
    }

    const fired: string[] = [];
    // Name order, so a batch of arrivals starts its runs in a stable order.
    const fresh = [...listed.values()]
      .filter((f) => seen.get(f.name) !== versionOf(f))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const file of fresh) {
      if (stopped) break;
      const version = versionOf(file);
      try {
        const outcome = fireTriggerThroughLedger(db, log, {
          triggerId,
          idempotencyKey: `storage:${epoch}:${file.name}:${version}`,
          fire: () =>
            launcher.fire(trigger, {
              fireKind: 'storage_event',
              body: fileBody(trigger.storageEvent, file),
            }),
        });
        // A launcher shutting down, or a trigger unbound under the poll, did
        // not decide about this file: leave it unseen so a later poll offers it
        // again (the ledger released its claim). Every other outcome, a
        // concurrency skip included, is the trigger's decision and is recorded.
        if (outcome.kind === 'unbound') continue;
        if (
          outcome.kind === 'fired' &&
          outcome.result.outcome === 'skipped' &&
          outcome.result.reason === SHUTDOWN_SKIP_REASON
        ) {
          break;
        }
      } catch (err) {
        log.error({ err, triggerId, path: file.name }, 'storage poll: fire failed');
        continue;
      }
      db.insert(storageEventObjects)
        .values({ triggerId, configEpoch: epoch, path: file.name, version, seenAt: at })
        .onConflictDoUpdate({
          target: [
            storageEventObjects.triggerId,
            storageEventObjects.configEpoch,
            storageEventObjects.path,
          ],
          set: { version, seenAt: at },
        })
        .run();
      fired.push(file.name);
    }
    return { kind: 'polled', fired, removed: gone.length };
  }

  function sync(): void {
    if (stopped) return;
    let all: Trigger[];
    try {
      all = listParsedTriggers(db, (triggerId, err) =>
        log.warn({ err, triggerId }, 'storage poll: skipping unparseable trigger row'),
      );
    } catch (err) {
      log.error({ err }, 'storage poll: failed to list triggers on sync');
      return;
    }
    const pollable = new Map<string, PollableTrigger>();
    for (const t of all) if (isPollable(t)) pollable.set(t.id, t);

    const keep = new Set<string>();
    for (const row of listPendingWakeups(db)) {
      if (row.kind !== STORAGE_POLL_KIND) continue;
      const parsed = StoragePollRefSchema.safeParse(row.ref);
      const trigger = parsed.success ? pollable.get(parsed.data.triggerId) : undefined;
      // DELETE, not cancel, as `scheduler.ts` explains: a cancelled row keeps
      // its dedupe key and would block re-seeding the same poll.
      if (
        !parsed.success ||
        trigger === undefined ||
        storageEventEpoch(trigger.storageEvent) !== parsed.data.epoch ||
        keep.has(trigger.id)
      ) {
        deleteWakeup(db, row.id);
      } else {
        keep.add(trigger.id);
      }
    }
    // A newly watched trigger polls at once, which takes its baseline.
    for (const [id, trigger] of pollable) {
      if (!keep.has(id))
        deps.arm(pollWakeup(trigger, now() - trigger.storageEvent.pollSeconds * 1000));
    }
  }

  function stop(): void {
    stopped = true;
    abort.abort();
  }

  async function idle(): Promise<void> {
    await Promise.allSettled([...inFlight.values()]);
  }

  return { handler, sync, stop, poll, idle };
}
