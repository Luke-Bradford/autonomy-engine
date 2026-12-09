import type { BigIntStats } from 'node:fs';
import { unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  azureBlobConnectionConfigSchema,
  copyFilesConfigSchema,
  copyMeasure,
  counted,
  formatZodIssues,
  s3ConnectionConfigSchema,
  SESSION_LOG_RUN_MAX_LINES,
  SessionLog,
  type CopyFilesConfig,
} from '@autonomy-studio/shared';
import { failed, sessionLogRunEvents } from './activity-events.js';
import { azureBlobTargetFrom } from './azure-blob-client.js';
import { azureBlobFilesStore } from './azure-blob-files-copy.js';
import { DatasetIoError } from './dataset-io-error.js';
import { byName } from './file-wildcard.js';
import {
  COUNTERS,
  Refusal,
  SKIP_WHY,
  folderCheck,
  materialize,
  openSource,
  outputsOf,
  planDir,
  segmentsBelow,
  selectSources,
  skipsFor,
  stampOf,
  syncDir,
  unchangedSince,
  type CopyPaths,
  type Counters,
  type SkipWhy,
} from './fs-files-copy.js';
import type { fsConnectionConfigSchema } from './fs-connection.js';
import {
  DEFAULT_MAX_LIST_ENTRIES,
  lstatOrNull,
  modifiedWindow,
  wildcardMatcher,
} from './fs-select.js';
import {
  TARGET_EXISTS,
  atomicReplace,
  closeQuietly,
  failFromError,
  makeTmpSuffix,
} from './fs-write.js';
import type { RemoteListedObject } from './remote-delete.js';
import { objectKey } from './remote-object.js';
import { runPool } from './run-pool.js';
import { s3TargetFrom } from './s3-client.js';
import { s3FilesStore } from './s3-files-copy.js';
import { writableFs } from './session-log-file.js';
import type { ActivityContext, ActivityEvent } from './types.js';
import { FS_STREAM_CHUNK_BYTES } from '../limits.js';
import type { z } from 'zod';

/**
 * #1404 OR13 — Copy · Files as-is (catalogue §4.1) where either end is an
 * object store: `s3` (S3d) or `azure_blob` (S4e), from or to `fs` or another
 * store. fs → fs stays `fs-files-copy.ts`'s. The fs end goes through that
 * module's own selection, confinement and atomic write, so a file on a disk is
 * chosen, confined and landed in the same words whichever store is at the
 * other end. Each store supplies a {@link FilesCopyStore} (`s3-files-copy.ts`,
 * `azure-blob-files-copy.ts`); the rules are the same.
 *
 * PLAN FIRST, WRITE SECOND, as on fs. Every file is selected and every target
 * confined before the first byte is written, so these refusals leave nothing
 * written or deleted: a path that leaves its connection's roots or prefix, two
 * files landing on one target (Flatten), a target that is its own source (a
 * store onto itself), and If file exists Fail with a target already there.
 *
 * WHAT IS BUILT: File and Folder (wildcard, Include subfolders, Modified
 * between), Preserve hierarchy and Flatten, If file exists, Keep or Delete
 * source, Skip missing files and Skip forbidden files, Degree of copy
 * parallelism, and the session log to the run log. Refused rather than
 * half-done (`notBuiltOnStores`): File list, Inline content, Merge, Move
 * source to, Load Incremental, Verify copied files and a log folder.
 *
 * A SOURCE IS ONLY REMOVED UNCHANGED. Delete source removes a file only once
 * its copy is durable, and only if it is still what was read: on fs the same
 * file, size and modified time (`unchangedSince`); on a store the same size
 * and last-modified time as listed, and every byte read. Otherwise the copy
 * fails and the source stays. On a store the delete is not conditional, so an
 * object replaced in the moment between that check and the delete is deleted
 * (S3b's residual, the same one).
 *
 * IF FILE EXISTS SKIP keeps the target and the source. fs → fs also removes a
 * source whose target holds its exact bytes, so a retry converges; that
 * comparison is not built across stores, so a retry here keeps those sources.
 *
 * NOT ATOMIC ACROSS FILES, as on fs: each file lands whole (a temp and a
 * rename on fs; one PUT, or a completed multipart upload or block list, on a
 * store), and a failure part-way leaves the files already copied, with the
 * counters reported first.
 */

type FsConfig = z.infer<typeof fsConnectionConfigSchema>;

/** What a files copy needs of an object store, at either end. Each call throws a classified `DatasetIoError`. */
export interface FilesCopyStore {
  /** The connection kind, as a refusal names it (`s3`). */
  readonly kind: string;
  /** What a refusal tells the owner to bind as the secret. */
  readonly secretName: string;
  readonly prefix: string | undefined;
  readonly writable: boolean | undefined;
  /** How a key is named in the outputs and messages (`s3://bucket/key`). */
  label(key: string): string;
  /** Where a key is across connections of this kind, for the self-copy check. */
  identity(key: string): string;
  /** The object at `key`, or `null` when no file is there. */
  head(key: string, signal: AbortSignal): Promise<RemoteListedObject | null>;
  /** The files in `folder` (ending in `/`): directly in it, or at every depth. */
  list(
    folder: string,
    options: {
      readonly recursive: boolean;
      readonly maxEntries: number;
      readonly signal: AbortSignal;
    },
  ): Promise<readonly RemoteListedObject[]>;
  /** The object's bytes as they arrive, or the 403 or 404 the store answered. */
  get(key: string, signal: AbortSignal): Promise<RemoteBody | 403 | 404>;
  remove(key: string, signal: AbortSignal): Promise<void>;
  exists(key: string, signal: AbortSignal): Promise<boolean>;
  /** Place `chunks` whole at `key`; with `noClobber`, only where nothing is. */
  upload(
    key: string,
    chunks: AsyncIterable<Buffer>,
    noClobber: boolean,
    signal: AbortSignal,
  ): Promise<'written' | 'exists'>;
}

/** An object being read: its bytes, and how to stop reading early. */
export interface RemoteBody {
  readonly chunks: AsyncIterable<Buffer>;
  close(): Promise<void>;
}

/** The source end of a cross-store copy. */
export type FilesCopySource =
  | { readonly kind: 'fs'; readonly config: FsConfig }
  | { readonly kind: 'store'; readonly store: FilesCopyStore };

/** A source file, opened: its bytes, then its removal once copied. */
interface OpenedItem {
  readonly chunks: AsyncIterable<Buffer>;
  /** Delete the source, refusing one that changed since it was read. */
  remove(read: number): Promise<void>;
  close(): Promise<void>;
}

/** One selected source file. `rel` is its `/`-separated path under the source path. */
interface SourceItem {
  readonly rel: string;
  /** Where it is, for the self-copy check; `null` on fs, which a store sink cannot reach. */
  readonly identity: string | null;
  open(): Promise<OpenedItem | SkipWhy>;
}

interface SourceSide {
  /** The source file or folder, as the `source` output names it. */
  readonly where: string;
  readonly items: readonly SourceItem[];
}

/** A planned target, confined. */
interface SinkTarget {
  /** Its path under the sink folder, for the log and the messages. */
  readonly rel: string;
  /** Its full path or store address, for `dest`. */
  readonly display: string;
  /** Two targets with one key are one file. fs folds case (`fs-files-copy.ts`'s rule). */
  readonly clashKey: string;
  readonly identity: string | null;
}

interface SinkSide {
  /** The sink folder, as the `dest` output names it. */
  readonly where: string;
  target(rel: string): Promise<SinkTarget>;
  exists(t: SinkTarget): Promise<boolean>;
  write(
    t: SinkTarget,
    chunks: AsyncIterable<Buffer>,
    noClobber: boolean,
  ): Promise<'written' | 'exists'>;
  /** Make a written target durable before its source is removed. */
  durable(t: SinkTarget): Promise<void>;
}

/** Carries an already-built `failed` event (from `atomicReplace`) out of the copy. */
class EventFailure extends Error {
  constructor(readonly event: ActivityEvent) {
    super('write failed');
  }
}

const COPY_ABORTED = 'file copy aborted';

function refuse(message: string): never {
  throw new Refusal(message);
}

/** The last segment of a `/`-separated path. */
const nameOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1);

/**
 * The settings not built across stores, refused with the setting's own title
 * before anything is read. `stores` names the store kinds in the copy.
 */
function notBuiltOnStores(cfg: CopyFilesConfig, stores: string): string | undefined {
  const yet = (what: string, instead: string) =>
    `${what} is not supported yet when either connection is ${stores}; ${instead}`;
  if (cfg.pathType === 'list') return yet('Path type File list', 'use File or Folder');
  if (cfg.pathType === 'inline') return yet('Path type Inline content', 'use File or Folder');
  if (cfg.copyBehavior === 'merge') {
    return yet('Copy behaviour Merge into one file', 'use Preserve hierarchy or Flatten');
  }
  if (cfg.afterCopy === 'move') return yet('After copy Move source to', 'use Delete source');
  if (cfg.load === 'incremental') {
    return yet('Load Incremental', 'use Load Full with Modified between');
  }
  if (cfg.validateDataConsistency) return yet('Verify copied files', 'turn it off');
  if (cfg.logLevel !== 'off' && cfg.logTo === 'folder') {
    return yet('A session log folder', 'write the log to the run log');
  }
  return undefined;
}

// ── Sources ──────────────────────────────────────────────────────────────

async function* fsChunks(fh: FileHandle): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(FS_STREAM_CHUNK_BYTES);
  for (;;) {
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield Buffer.from(buffer.subarray(0, bytesRead));
  }
}

async function fsSource(
  cfg: CopyFilesConfig,
  config: FsConfig,
  contains: (mtimeMs: number) => boolean,
  signal: AbortSignal,
  onSkip: (rel: string, why: SkipWhy, folder: boolean) => void,
): Promise<SourceSide> {
  const skips = skipsFor(cfg, signal);
  const { root, files } = await selectSources(
    cfg,
    config,
    (st: BigIntStats) => contains(Number(st.mtimeNs) / 1e6),
    signal,
    skips,
    onSkip,
  );
  return {
    where: root,
    items: files.map((s) => ({
      rel: s.rel.split(sep).join('/'),
      identity: null,
      async open() {
        const opened = await openSource(s, skips);
        if (typeof opened === 'string') return opened;
        return {
          chunks: fsChunks(opened.fh),
          async remove(read) {
            await unchangedSince(s, stampOf(opened.st, read));
            await unlink(s.abs);
          },
          close: () => closeQuietly(opened.fh),
        };
      },
    })),
  };
}

async function storeSource(
  cfg: CopyFilesConfig,
  store: FilesCopyStore,
  contains: (mtimeMs: number) => boolean,
  signal: AbortSignal,
): Promise<SourceSide> {
  const sourcePath = cfg.sourcePath ?? refuse('a file or folder copy needs a source path');
  const named = cfg.pathType === 'folder' ? sourcePath.replace(/\/$/, '') : sourcePath;
  const resolved = objectKey(store.prefix, named);
  if (!resolved.ok) refuse(resolved.error);
  const key = resolved.key;
  const where = store.label(key);

  let listed: { key: string; rel: string; size: number; lastModified: number }[];
  if (cfg.pathType === 'file') {
    const head = await store.head(key, signal);
    if (head === null) refuse(`source path '${sourcePath}' does not exist`);
    listed = contains(head.lastModified) ? [{ ...head, rel: nameOf(key) }] : [];
  } else {
    // A store cannot tell a missing folder from an empty one: both select nothing.
    const folder = `${key}/`;
    const matches = wildcardMatcher(cfg.wildcard);
    listed = (
      await store.list(folder, {
        recursive: cfg.recursive,
        maxEntries: DEFAULT_MAX_LIST_ENTRIES,
        signal,
      })
    )
      // A folder marker (`name/`) is not a file.
      .filter((o) => !o.key.endsWith('/'))
      .map((o) => ({ ...o, rel: o.key.slice(folder.length) }))
      .filter((o) => matches(nameOf(o.rel)) && contains(o.lastModified))
      .sort((a, b) => byName(a.rel, b.rel));
  }

  // ADF's rule, as on fs: only a source of several files skips one.
  const skipOf = (status: 403 | 404): SkipWhy | undefined => {
    if (cfg.pathType === 'file') return undefined;
    if (status === 404 && cfg.skipMissingFiles) return 'missing';
    if (status === 403 && cfg.skipForbiddenFiles) return 'forbidden';
    return undefined;
  };
  return {
    where,
    items: listed.map((o) => ({
      rel: o.rel,
      identity: store.identity(o.key),
      async open() {
        const got = await store.get(o.key, signal);
        if (typeof got === 'number') {
          const why = skipOf(got);
          if (why !== undefined) return why;
          throw new DatasetIoError(
            'permanent',
            `reading ${store.label(o.key)} failed: ${got === 404 ? 'it is not there' : 'access denied'}`,
          );
        }
        return {
          chunks: got.chunks,
          async remove(read) {
            const now = await store.head(o.key, signal);
            const changed =
              now === null
                ? 'it was removed'
                : read !== o.size
                  ? `it was listed at ${counted(o.size, 'byte')}, and the copy read ${counted(read, 'byte')}`
                  : now.size !== o.size || now.lastModified !== o.lastModified
                    ? 'it was written again'
                    : undefined;
            if (changed !== undefined) {
              refuse(
                `source '${o.rel}' changed while it was copied, so it was left in place: ${changed}`,
              );
            }
            await store.remove(o.key, signal);
          },
          close: () => got.close(),
        };
      },
    })),
  };
}

// ── Sinks ────────────────────────────────────────────────────────────────

async function fsSink(
  config: FsConfig,
  sinkFolder: string | undefined,
  tmpSuffix: string,
  signal: AbortSignal,
): Promise<SinkSide> {
  const dir = await planDir(config.roots, sinkFolder);
  const folders = folderCheck();
  const changed = new Set<string>();
  const made = new Map<string, Promise<void>>();
  const segmentsOf = (rel: string) => segmentsBelow(dir.path, rel, 'sink file');
  return {
    where: dir.path,
    async target(rel) {
      const segments = segmentsOf(rel);
      const display = join(dir.path, ...segments);
      await folders(dir.base, [...dir.missing, ...segments.slice(0, -1)]);
      const existing = await lstatOrNull(display);
      if (existing?.isDirectory() === true) {
        refuse(`'${display}' is a folder, so a file cannot be written there`);
      }
      return { rel: segments.join('/'), display, clashKey: display.toLowerCase(), identity: null };
    },
    async exists(t) {
      return (await lstatOrNull(t.display)) !== null;
    },
    async write(t, chunks, noClobber) {
      const segments = segmentsOf(t.rel);
      const parent = await materialize(
        dir.base,
        [...dir.missing, ...segments.slice(0, -1)],
        changed,
        made,
      );
      // `atomicReplace` classifies what `writeInto` throws as an fs error; a
      // source read that failed (a store fault mid-stream) keeps its own kind.
      let readError: unknown;
      const result = await atomicReplace(
        join(parent, segments[segments.length - 1]!),
        tmpSuffix,
        signal,
        async (fh) => {
          const it = chunks[Symbol.asyncIterator]();
          try {
            for (;;) {
              if (signal.aborted) throw new Error(COPY_ABORTED);
              let next: IteratorResult<Buffer>;
              try {
                next = await it.next();
              } catch (err) {
                readError = err;
                throw err;
              }
              if (next.done === true) break;
              const chunk = next.value;
              let off = 0;
              while (off < chunk.length) {
                off += (await fh.write(chunk, off, chunk.length - off)).bytesWritten;
              }
            }
          } finally {
            if (readError === undefined) await it.return?.();
          }
        },
        { noClobber },
      );
      if (readError !== undefined) throw readError;
      if (result === TARGET_EXISTS) return 'exists';
      if (result !== undefined) throw new EventFailure(result);
      return 'written';
    },
    async durable(t) {
      // The rename's folder, and any folder made, flushed: a power loss after
      // the source is removed must not lose the copy too.
      const dirs = new Set([...changed, dirname(t.display)]);
      changed.clear();
      for (const d of dirs) await syncDir(d);
    },
  };
}

function storeSink(
  store: FilesCopyStore,
  sinkFolder: string | undefined,
  signal: AbortSignal,
): SinkSide {
  const folder = sinkFolder?.replace(/\/$/, '');
  const keyOf = (path: string, rel = ''): string => {
    const key = objectKey(store.prefix, rel === '' ? path : `${path}/${rel}`);
    return key.ok ? key.key : refuse(key.error);
  };
  const targetKey = (rel: string) => (folder === undefined ? keyOf(rel) : keyOf(folder, rel));
  // The sink folder's own key, confined as each target's is.
  const base = folder === undefined ? (store.prefix ?? '').replace(/\/$/, '') : keyOf(folder, '');
  return {
    where: store.label(base),
    async target(rel) {
      const key = targetKey(rel);
      return { rel, display: store.label(key), clashKey: key, identity: store.identity(key) };
    },
    exists: (t) => store.exists(t.clashKey, signal),
    write: (t, chunks, noClobber) => store.upload(t.clashKey, chunks, noClobber, signal),
    // A store answers a write once the object is placed, durable.
    durable: async () => undefined,
  };
}

// ── The copy ─────────────────────────────────────────────────────────────

/** The sink of a cross-store copy, checked: writes allowed, and a store sink's secret. */
function sinkConfigOf(
  ctx: ActivityContext,
  sinkSecret: string | null,
):
  | { readonly kind: 'fs'; readonly config: FsConfig }
  | { readonly kind: 'store'; readonly store: FilesCopyStore } {
  const sink = ctx.sink;
  if (sink?.kind === 'fs') {
    const parsed = writableFs(sink.connectionConfig, 'sink');
    return parsed.ok ? { kind: 'fs', config: parsed.config } : refuse(parsed.error);
  }
  const secret = sinkSecret ?? '';
  let store: FilesCopyStore;
  if (sink?.kind === 's3') {
    const parsed = s3ConnectionConfigSchema.safeParse(sink.connectionConfig);
    if (!parsed.success) {
      refuse(`invalid s3 sink connection config: ${formatZodIssues(parsed.error.issues)}`);
    }
    store = s3FilesStore(parsed.data, s3TargetFrom(parsed.data, secret));
  } else if (sink?.kind === 'azure_blob') {
    const parsed = azureBlobConnectionConfigSchema.safeParse(sink.connectionConfig);
    if (!parsed.success) {
      refuse(`invalid azure_blob sink connection config: ${formatZodIssues(parsed.error.issues)}`);
    }
    store = azureBlobFilesStore(parsed.data, azureBlobTargetFrom(parsed.data, secret));
  } else {
    refuse('a files copy writes to a file connection, and the sink is not one');
  }
  if (store.writable !== true) {
    refuse('the sink connection does not allow writes; turn on Allow writes on that connection');
  }
  if (sinkSecret === null || sinkSecret === '') {
    refuse(
      `the ${store.kind} sink connection has no secret — bind the ${store.secretName} as the connection secret`,
    );
  }
  return { kind: 'store', store };
}

/** A thrown error as the node's failure: a store error keeps its kind, a refusal is permanent. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (err instanceof EventFailure) return err.event;
  if (signal.aborted) return failed('cancelled', COPY_ABORTED);
  if (err instanceof Refusal) return failed('permanent', err.message);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failFromError(err, signal);
}

export async function* runRemoteFilesCopy(
  ctx: ActivityContext,
  source: FilesCopySource,
  sinkSecret: string | null,
): AsyncIterable<ActivityEvent> {
  const startedMs = performance.now();
  const input = copyFilesConfigSchema.safeParse(ctx.input);
  if (!input.success) {
    yield failed(
      'permanent',
      `invalid copy (files) config: ${formatZodIssues(input.error.issues)}`,
    );
    return;
  }
  const cfg = input.data;
  const signal = ctx.signal;
  const stores = [...new Set([source.kind === 'store' ? source.store.kind : 'fs', ctx.sink?.kind])]
    .filter((k) => k !== undefined && k !== 'fs')
    .join(' or ');
  const notBuilt = notBuiltOnStores(cfg, stores);
  if (notBuilt !== undefined) {
    yield failed('permanent', notBuilt);
    return;
  }
  const window = modifiedWindow(cfg.modifiedStart, cfg.modifiedEnd);
  if (!window.ok) {
    yield failed('permanent', window.error);
    return;
  }
  const sourceWritable = source.kind === 'fs' ? source.config.writable : source.store.writable;
  if (cfg.afterCopy === 'delete' && sourceWritable !== true) {
    yield failed(
      'permanent',
      'After copy is Delete source, and the source connection does not allow writes; turn on Allow writes on it',
    );
    return;
  }

  const c: Counters = Object.fromEntries(COUNTERS.map((k) => [k, 0])) as Counters;
  const log = new SessionLog(cfg.logLevel, undefined, { keepAtMost: SESSION_LOG_RUN_MAX_LINES });
  let width = 1;
  let where: CopyPaths | undefined;
  let started = false;
  const outputs = () =>
    outputsOf(
      c,
      where,
      copyMeasure(startedMs, performance.now(), c.bytesRead, { verified: false, result: 'none' }),
      width,
      null,
      undefined,
    );
  const onSkip = (rel: string, why: SkipWhy, folder: boolean) => {
    if (!folder) c.filesSkipped += 1;
    log.add('Warning', 'FileSkip', rel, `skipped: ${folder ? 'folder ' : ''}${SKIP_WHY[why]}`);
  };

  try {
    // ── Plan ────────────────────────────────────────────────────────────
    const sinkConfig = sinkConfigOf(ctx, sinkSecret);
    const sink =
      sinkConfig.kind === 'fs'
        ? await fsSink(sinkConfig.config, cfg.sinkFolder, makeTmpSuffix(ctx), signal)
        : storeSink(sinkConfig.store, cfg.sinkFolder, signal);
    const chosen =
      source.kind === 'fs'
        ? await fsSource(cfg, source.config, window.contains, signal, onSkip)
        : await storeSource(cfg, source.store, window.contains, signal);

    const targetRel = (rel: string) =>
      cfg.pathType === 'file'
        ? (cfg.sinkFileName ?? nameOf(rel))
        : cfg.copyBehavior === 'flatten'
          ? nameOf(rel)
          : rel;
    const sourceIds = new Set(chosen.items.map((i) => i.identity).filter((i) => i !== null));
    const seen = new Map<string, string>();
    const plan: { item: SourceItem; target: SinkTarget }[] = [];
    for (const item of chosen.items) {
      const target = await sink.target(targetRel(item.rel));
      const clash = seen.get(target.clashKey);
      if (clash !== undefined) {
        refuse(`'${clash}' and '${item.rel}' would both be written to '${target.rel}'`);
      }
      seen.set(target.clashKey, item.rel);
      if (target.identity !== null && sourceIds.has(target.identity)) {
        refuse(
          `'${target.display}' is one of the files being copied; a copy cannot write over its own source`,
        );
      }
      if (cfg.ifExists === 'fail' && (await sink.exists(target))) {
        refuse(`'${target.display}' already exists and If file exists is Fail`);
      }
      plan.push({ item, target });
    }
    // Named as the plan names them, so `dest` is known when nothing is selected too.
    where = {
      source: chosen.where,
      dest:
        cfg.pathType === 'file'
          ? (plan[0]?.target ?? (await sink.target(cfg.sinkFileName ?? nameOf(chosen.where))))
              .display
          : sink.where,
    };

    // ── Write ───────────────────────────────────────────────────────────
    started = true;
    const noClobber = cfg.ifExists !== 'overwrite';
    const skipExisting = (t: SinkTarget, item: SourceItem) => {
      c.filesSkipped += 1;
      const skipped = `skipped: '${t.rel}' already exists and If file exists is Skip`;
      log.add(
        'Warning',
        'FileSkip',
        item.rel,
        cfg.afterCopy === 'keep' ? skipped : `${skipped}; the source is kept`,
      );
    };
    const copyOne = async ({ item, target }: (typeof plan)[number]): Promise<void> => {
      if (signal.aborted) throw new DatasetIoError('cancelled', COPY_ABORTED);
      // Skip looks first, so a target already there costs no read.
      if (cfg.ifExists === 'skip' && (await sink.exists(target))) {
        skipExisting(target, item);
        return;
      }
      const opened = await item.open();
      if (typeof opened === 'string') {
        onSkip(item.rel, opened, false);
        return;
      }
      try {
        let read = 0;
        const counting = async function* () {
          for await (const chunk of opened.chunks) {
            read += chunk.length;
            yield chunk;
          }
        };
        const result = await sink.write(target, counting(), noClobber);
        if (result === 'exists') {
          if (cfg.ifExists === 'fail') {
            refuse(`'${target.display}' appeared during the copy and If file exists is Fail`);
          }
          skipExisting(target, item);
          return;
        }
        c.filesRead += 1;
        c.filesWritten += 1;
        c.bytesRead += read;
        c.bytesWritten += read;
        log.add('Info', 'FileRead', item.rel, `read ${counted(read, 'byte')}`);
        log.add(
          'Info',
          'FileWrite',
          target.rel,
          `wrote ${counted(read, 'byte')} from '${item.rel}'`,
        );
        if (cfg.afterCopy === 'delete') {
          await sink.durable(target);
          await opened.remove(read);
          c.filesDeleted += 1;
        }
      } finally {
        await opened.close();
      }
    };
    width = Math.max(1, Math.min(cfg.parallelCopies, plan.length));
    const failure = await runPool(plan, width, copyOne);
    if (failure !== undefined) throw failure.err;
    if (signal.aborted) throw new DatasetIoError('cancelled', COPY_ABORTED);
  } catch (err) {
    yield* sessionLogRunEvents(log);
    // Once writing began, the counters say what was done before the failure.
    if (started) {
      for (const [name, value] of Object.entries(outputs())) yield { type: 'output', name, value };
    }
    yield failFrom(err, signal);
    return;
  }
  yield* sessionLogRunEvents(log);
  yield { type: 'succeeded', outputs: outputs() };
}
