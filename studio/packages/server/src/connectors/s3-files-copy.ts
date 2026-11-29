import type { BigIntStats } from 'node:fs';
import { unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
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
import { runPool } from './run-pool.js';
import {
  S3_OBJECT_EXISTS,
  s3DeleteObject,
  s3GetObject,
  s3ListObjects,
  s3ObjectExists,
  s3ObjectHead,
  s3ObjectKey,
  s3ResponseBytes,
  s3TargetFrom,
  s3Upload,
  type S3ConnectionConfig,
  type S3Target,
} from './s3-client.js';
import { writableFs } from './session-log-file.js';
import type { ActivityContext, ActivityEvent } from './types.js';
import { FS_STREAM_CHUNK_BYTES } from '../limits.js';
import type { z } from 'zod';

/**
 * #1404 OR13 S3d — Copy · Files as-is (catalogue §4.1) where either end is an
 * `s3` connection: fs → s3, s3 → fs and s3 → s3. fs → fs stays
 * `fs-files-copy.ts`'s. The fs end goes through that module's own selection,
 * confinement and atomic write, so a file on a disk is chosen, confined and
 * landed in the same words whichever store is at the other end.
 *
 * PLAN FIRST, WRITE SECOND, as on fs. Every file is selected and every target
 * confined before the first byte is written, so these refusals leave nothing
 * written or deleted: a path that leaves its connection's roots or prefix, two
 * files landing on one target (Flatten), a target that is its own source (s3
 * → s3), and If file exists Fail with a target already there.
 *
 * WHAT IS BUILT: File and Folder (wildcard, Include subfolders, Modified
 * between), Preserve hierarchy and Flatten, If file exists, Keep or Delete
 * source, Skip missing files and Skip forbidden files, Degree of copy
 * parallelism, and the session log to the run log. Refused rather than
 * half-done (`notBuiltOnS3`): File list, Inline content, Merge, Move source to,
 * Load Incremental, Verify copied files and a log folder.
 *
 * A SOURCE IS ONLY REMOVED UNCHANGED. Delete source removes a file only once
 * its copy is durable, and only if it is still what was read: on fs the same
 * file, size and modified time (`unchangedSince`); on s3 the same size and
 * Last-Modified as listed, and every byte read. Otherwise the copy fails and
 * the source stays. On s3 the delete is not conditional, so an object
 * replaced in the moment between that check and the delete is deleted (S3b's
 * residual, the same one).
 *
 * IF FILE EXISTS SKIP keeps the target and the source. fs → fs also removes a
 * source whose target holds its exact bytes, so a retry converges; that
 * comparison is not built across stores, so a retry here keeps those sources.
 *
 * NOT ATOMIC ACROSS FILES, as on fs: each file lands whole (a temp and a
 * rename on fs, one PUT or a completed multipart upload on s3), and a failure
 * part-way leaves the files already copied, with the counters reported first.
 */

type FsConfig = z.infer<typeof fsConnectionConfigSchema>;

/** The source store a copy runs on. */
export type FilesCopySource =
  | { readonly kind: 'fs'; readonly config: FsConfig }
  | { readonly kind: 's3'; readonly config: S3ConnectionConfig; readonly target: S3Target };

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
  /** Where it is, for the self-copy check; `null` on fs, which a sink on s3 cannot reach. */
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
  /** Its full path or `s3://` address, for `dest`. */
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

/** Where an s3 object is, across connections: the endpoint, bucket and key. */
function s3Identity(config: S3ConnectionConfig, key: string): string {
  return `${config.endpoint ?? `s3.${config.region}.amazonaws.com`}/${config.bucket}/${key}`;
}

/** The last segment of a `/`-separated path. */
const nameOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1);

/**
 * The settings this slice has not built across stores, refused with the
 * setting's own title before anything is read.
 */
function notBuiltOnS3(cfg: CopyFilesConfig): string | undefined {
  const yet = (what: string, instead: string) =>
    `${what} is not supported yet when either connection is s3; ${instead}`;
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

async function s3Source(
  cfg: CopyFilesConfig,
  config: S3ConnectionConfig,
  target: S3Target,
  contains: (mtimeMs: number) => boolean,
  signal: AbortSignal,
): Promise<SourceSide> {
  const sourcePath = cfg.sourcePath ?? refuse('a file or folder copy needs a source path');
  const named = cfg.pathType === 'folder' ? sourcePath.replace(/\/$/, '') : sourcePath;
  const resolved = s3ObjectKey(config.prefix, named);
  if (!resolved.ok) refuse(resolved.error);
  const key = resolved.key;
  const where = `s3://${target.bucket}/${key}`;

  let listed: { key: string; rel: string; size: number; lastModified: number }[];
  if (cfg.pathType === 'file') {
    const head = await s3ObjectHead(target, key, signal);
    if (head === null) refuse(`source path '${sourcePath}' does not exist`);
    listed = contains(head.lastModified) ? [{ ...head, rel: nameOf(key) }] : [];
  } else {
    // S3 cannot tell a missing folder from an empty one: both select nothing.
    const folder = `${key}/`;
    const matches = wildcardMatcher(cfg.wildcard);
    listed = (
      await s3ListObjects(target, folder, {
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
      identity: s3Identity(config, o.key),
      async open() {
        const got = await s3GetObject(target, o.key, signal);
        if (typeof got === 'number') {
          const why = skipOf(got);
          if (why !== undefined) return why;
          throw new DatasetIoError(
            'permanent',
            `reading s3://${target.bucket}/${o.key} failed: ${got === 404 ? 'it is not there' : 'access denied'}`,
          );
        }
        return {
          chunks: s3ResponseBytes(got.response, got.what, signal),
          async remove(read) {
            const now = await s3ObjectHead(target, o.key, signal);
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
            await s3DeleteObject(target, o.key, signal);
          },
          close: async () => {
            await got.response.body?.cancel().catch(() => undefined);
          },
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
      // source read that failed (an S3 fault mid-stream) keeps its own kind.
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

function s3Sink(
  config: S3ConnectionConfig,
  target: S3Target,
  sinkFolder: string | undefined,
  signal: AbortSignal,
): SinkSide {
  const folder = sinkFolder?.replace(/\/$/, '');
  const keyOf = (path: string, rel = ''): string => {
    const key = s3ObjectKey(config.prefix, rel === '' ? path : `${path}/${rel}`);
    return key.ok ? key.key : refuse(key.error);
  };
  const targetKey = (rel: string) => (folder === undefined ? keyOf(rel) : keyOf(folder, rel));
  // The sink folder's own key, confined as each target's is.
  const base = folder === undefined ? (config.prefix ?? '').replace(/\/$/, '') : keyOf(folder, '');
  return {
    where: `s3://${target.bucket}/${base}`,
    async target(rel) {
      const key = targetKey(rel);
      return {
        rel,
        display: `s3://${target.bucket}/${key}`,
        clashKey: key,
        identity: s3Identity(config, key),
      };
    },
    exists: (t) => s3ObjectExists(target, t.clashKey, signal),
    async write(t, chunks, noClobber) {
      const result = await s3Upload(target, t.clashKey, chunks, { ifNoneMatch: noClobber, signal });
      return result === S3_OBJECT_EXISTS ? 'exists' : 'written';
    },
    // A PUT or a completed upload is durable once S3 answers it.
    durable: async () => undefined,
  };
}

// ── The copy ─────────────────────────────────────────────────────────────

/** The sink of a cross-store copy, checked: writes allowed, and an s3 sink's secret. */
function sinkConfigOf(
  ctx: ActivityContext,
  sinkSecret: string | null,
):
  | { readonly kind: 'fs'; readonly config: FsConfig }
  | { readonly kind: 's3'; readonly config: S3ConnectionConfig; readonly target: S3Target } {
  if (ctx.sink?.kind === 'fs') {
    const parsed = writableFs(ctx.sink.connectionConfig, 'sink');
    return parsed.ok ? { kind: 'fs', config: parsed.config } : refuse(parsed.error);
  }
  if (ctx.sink?.kind !== 's3') {
    refuse('a files copy writes to a file connection, and the sink is not one');
  }
  const parsed = s3ConnectionConfigSchema.safeParse(ctx.sink.connectionConfig);
  if (!parsed.success) {
    refuse(`invalid s3 sink connection config: ${formatZodIssues(parsed.error.issues)}`);
  }
  if (parsed.data.writable !== true) {
    refuse('the sink connection does not allow writes; turn on Allow writes on that connection');
  }
  if (sinkSecret === null || sinkSecret === '') {
    refuse(
      'the s3 sink connection has no secret — bind the secret access key as the connection secret',
    );
  }
  return { kind: 's3', config: parsed.data, target: s3TargetFrom(parsed.data, sinkSecret) };
}

/** A thrown error as the node's failure: an S3 error keeps its kind, a refusal is permanent. */
function failFrom(err: unknown, signal: AbortSignal): ActivityEvent {
  if (err instanceof EventFailure) return err.event;
  if (signal.aborted) return failed('cancelled', COPY_ABORTED);
  if (err instanceof Refusal) return failed('permanent', err.message);
  if (err instanceof DatasetIoError) return failed(err.kind, err.message);
  return failFromError(err, signal);
}

export async function* runS3FilesCopy(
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
  const notBuilt = notBuiltOnS3(cfg);
  if (notBuilt !== undefined) {
    yield failed('permanent', notBuilt);
    return;
  }
  const window = modifiedWindow(cfg.modifiedStart, cfg.modifiedEnd);
  if (!window.ok) {
    yield failed('permanent', window.error);
    return;
  }
  if (cfg.afterCopy === 'delete' && source.config.writable !== true) {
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
        : s3Sink(sinkConfig.config, sinkConfig.target, cfg.sinkFolder, signal);
    const chosen =
      source.kind === 'fs'
        ? await fsSource(cfg, source.config, window.contains, signal, onSkip)
        : await s3Source(cfg, source.config, source.target, window.contains, signal);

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
