import { constants as fsConstants } from 'node:fs';
import { open, opendir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { z } from 'zod';
import {
  COPY_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  DELETE_ACTIVITY_TYPE,
  deleteConfigSchema,
  DATASET_CONFIG_SCHEMAS,
  LOOKUP_ACTIVITY_TYPE,
  FILE_COPY_ACTIVITY_TYPE,
  FILE_DELETE_ACTIVITY_TYPE,
  FILE_LIST_ACTIVITY_TYPE,
  FILE_MOVE_ACTIVITY_TYPE,
  FILE_READ_ACTIVITY_TYPE,
  FILE_WRITE_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  getMetadataConfigSchema,
  getMetadataKindIssue,
  WARNING_CODES,
  fileCopyConfigSchema,
  fileDeleteConfigSchema,
  fileListConfigSchema,
  fileMoveConfigSchema,
  fileReadConfigSchema,
  fileWriteConfigSchema,
  formatZodIssues,
  type CoercionOptions,
  type DatasetAddress,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import {
  atomicReplace,
  closeQuietly,
  failFromError,
  makeTmpSuffix,
  streamInto,
} from './fs-write.js';
import { DEFAULT_MAX_LIST_ENTRIES, DEFAULT_MAX_READ_BYTES, direntType } from './fs-select.js';
import { runLookupActivity } from './lookup.js';
import type { SourceIo } from './source-io.js';
import type { ActivityContext, ActivityEvent, ConnectorAdapter, ResolvedDataset } from './types.js';
// #1119 M4 — the confinement guard moved OUT of this file so the `sqlite` store
// connector shares the one hardened implementation rather than mirroring it
// (data-movement spec §8). `fs` is still its primary caller and still layers
// `O_NOFOLLOW` on top at open time.
import { failed } from './activity-events.js';
import { O_NOFOLLOW, resolveWithinRoots } from './confine.js';
// #1165 M7 slice 2 — the connection schema and the errno classifier moved OUT
// to `fs-connection.ts` so the `delimited` store reader can re-validate and
// classify WITHOUT importing this adapter, which slice 3 makes import IT.
import { fsConnectionConfigSchema, notAnFsKind } from './fs-connection.js';
import {
  describeJsonDatasetColumns,
  jsonCoercionFor,
  readJsonDatasetBatches,
  resolveJsonDatasetAddress,
} from './json-io.js';
import {
  describeParquetDatasetColumns,
  parquetCoercionFor,
  readParquetDatasetBatches,
  resolveParquetDatasetAddress,
} from './parquet-io.js';
// #1167 M7 slice 3 — `fs` becomes a STORE. The copy arm below pairs this
// adapter's `delimited` reader with sqlite's writer, so the import direction is
// `fs.ts` -> `delimited-io.ts` + `sqlite.ts` -> `copy.ts`. NOT a cycle: `copy.ts`
// imports neither store, which is the property its own docblock protects.
import { runCopyActivity } from './copy.js';
import { runFilesCopy } from './fs-files-copy.js';
import { runRemoteFilesCopy } from './remote-files-copy.js';
import { DELETE_ABORTED, runDelete } from './fs-delete.js';
import { doGetMetadata } from './fs-metadata.js';
import { refuseForeignSink, writeRowsToSink } from './copy-sink.js';
import {
  describeExcelDatasetColumns,
  excelCoercionFor,
  readExcelDatasetBatches,
  resolveExcelDatasetAddress,
} from './excel-io.js';
import {
  delimitedCoercionFor,
  describeDelimitedDatasetColumns,
  readDelimitedDatasetBatches,
  resolveDelimitedDatasetAddress,
} from './delimited-io.js';
// The SERVER's sqlite connection schema, not the shared one: it adds the
// absolute-root refinement that `node:path` cannot express in a browser-safe
// package, so this arm's sink gate is the SAME check `sqlite.ts`'s own arm makes
// rather than a weaker one that leans on the writer re-parsing.

/**
 * The `fs` connector adapter (#4 A11 + A12) — the FIRST non-http/LLM connector,
 * and the first to serve MORE THAN ONE activity type through ONE adapter: all six
 * file activities (`file_read`/`file_write` from A11, `file_copy`/`file_move`/
 * `file_delete`/`file_list` from A12) bind an `fs` connection, so `runActivity`
 * selects the operation from `ctx.activityType`.
 *
 * As of #996 M7 slice 3 (#1167) it is ALSO A STORE: it serves a seventh
 * activity, `copy`, as the SOURCE end of a `delimited` -> `sqlite` copy, and it
 * implements `resolveDatasetAddress` so a dispatch can record where it read
 * from. Those two roles share nothing but the connection's `roots`, and the
 * confinement guard below is what makes that sharing safe — a dataset's `path`
 * is confined by exactly the same rule as a `file_read`'s. It is CREDENTIAL-LESS — the
 * `secret` / `secretFields` arguments are always empty (the catalog declares no
 * `secretSinkFields`, and an `fs` connection carries no `secretRef`). EVERY
 * pipeline-supplied path (`path`/`source`/`dest`) runs through the same
 * server-side `resolveWithinRoots` guard below before any I/O touches it.
 *
 * SECURITY MODEL (the ticket's core). Two trust tiers:
 *  - The connection `config.roots` is ADMIN-authored (server-side, never
 *    pipeline-supplied) — the allowlist of base directories every file activity
 *    is confined to. An admin who sets `roots:['/']` has chosen to; the guard
 *    does not defend the machine against its own operator.
 *  - The activity `path` is PIPELINE-supplied — it arrives already
 *    `${}`-substituted (`ctx.input.path`), so it may derive from untrusted run
 *    data. The guard confines it to the roots regardless of what it contains.
 *
 * The path-traversal + symlink guard (`resolveWithinRoots`) is enforced HERE, on
 * the server, so a client cannot bypass it:
 *  1. `..` is collapsed lexically (`path.resolve`), so `root/../etc/passwd`
 *     normalises to `/etc/passwd` and fails containment.
 *  2. The allowed roots AND the target's parent directory are canonicalised with
 *     `realpath`, so an INTERMEDIATE symlink (a link inside a root pointing out)
 *     is resolved before the containment check — it cannot smuggle the target
 *     outside the roots.
 *  3. A symlink AT the target itself (the classic read-exfiltration /
 *     write-through-a-symlink escape) is refused two ways: `lstat` on the final
 *     path rejects a symlink target PORTABLY (independent of `O_NOFOLLOW`, which
 *     is absent on some platforms), and the opens ALSO pass `O_NOFOLLOW` as
 *     defence-in-depth that closes the `lstat`→open TOCTOU where the OS supports
 *     it. The connector never traverses a symlink at the target — it operates
 *     only on real files within the canonical roots.
 *
 * `file_write` is CRASH-SAFE: it writes to a sibling temp file (also inside the
 * canonical parent) and atomically `rename`s it over the target, so a crash or
 * cancel mid-write leaves the target either fully old or fully new, never a
 * half-written file (the write is non-idempotent, so a torn file would be a real
 * integrity risk).
 *
 * OUTCOME MAPPING: a completed read/write is `succeeded`. A denied path or a bad
 * config is `permanent` (a config mistake does not fix itself on retry). OS
 * errors map by errno: a small allowlist of genuinely-retryable conditions
 * (`EAGAIN`/`EBUSY`/`EMFILE`/… — a busy/contended FS) is `transient`; EVERYTHING
 * else is `permanent`. This is deliberately STRICTER than the http adapter's
 * default-transient: an fs failure is usually deterministic (missing file, no
 * permission, is-a-directory), and `file_write` is NON-idempotent, so a
 * blind retry of an unclassified failure could repeat a write — fail-safe is to
 * NOT retry unless we positively recognise the condition as transient.
 */

// The per-activity input shapes are the SHARED `file*ConfigSchema` (#578): the
// SAME schema the catalog `configSchema` and `dispatchConfigSchema` declare
// (`shared/catalog/fs-activity-config.ts`), imported here so the palette, the
// save gate (#1480) and this live-request guard can never drift. `input` here
// is the node's prepared (substituted) value.

/**
 * What an abort BEFORE any dispatch is called, per activity.
 *
 * The six file activities have always said "file activity aborted". A `copy`
 * dispatched on this connection is not one of them — it is a dataset copy whose
 * source happens to be a file — and reporting it as a file activity would send
 * an operator looking for a `file_*` node that does not exist in their pipeline.
 * #1221 adds `lookup` for the same reason, and it is the case that shows the
 * default was never "everything else": a lookup over a CSV is a dataset read,
 * and it said "file activity aborted" until this table named it.
 */
const ABORT_REASONS: Readonly<Record<string, string>> = {
  [COPY_ACTIVITY_TYPE]: 'dataset copy aborted',
  [COPY_FILES_ACTIVITY_TYPE]: 'file copy aborted',
  [DELETE_ACTIVITY_TYPE]: DELETE_ABORTED,
  [LOOKUP_ACTIVITY_TYPE]: 'dataset lookup aborted',
};

function abortedReason(activityType: string): string {
  return ABORT_REASONS[activityType] ?? 'file activity aborted';
}

/** The confined canonical path, or the terminal `failed` event to yield instead. */
type Resolved = { ok: true; path: string } | { ok: false; event: ActivityEvent };

/**
 * Confine ONE pipeline-supplied path to the roots, mapping both a policy denial
 * (outside-roots / symlink → `permanent`) and a genuine fs error (`realpath`
 * throwing on a missing parent → errno-classified) to a terminal `failed` event.
 * The SSOT every file activity resolves through, so the guard has one call shape.
 */
async function resolveOrFail(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  requested: string,
  signal: AbortSignal,
): Promise<Resolved> {
  try {
    const resolved = await resolveWithinRoots(cfg.roots, requested, 'fs');
    if (!resolved.ok) return { ok: false, event: failed('permanent', resolved.error) };
    return { ok: true, path: resolved.path };
  } catch (err) {
    return { ok: false, event: failFromError(err, signal) };
  }
}

/** Confine BOTH ends of a two-path op (`file_copy`/`file_move`), short-circuiting on the first denial. */
async function resolveSourceDest(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  source: string,
  dest: string,
  signal: AbortSignal,
): Promise<{ ok: true; source: string; dest: string } | { ok: false; event: ActivityEvent }> {
  const s = await resolveOrFail(cfg, source, signal);
  if (!s.ok) return s;
  const d = await resolveOrFail(cfg, dest, signal);
  if (!d.ok) return d;
  return { ok: true, source: s.path, dest: d.path };
}

/**
 * `file_read` (Lookup · Whole file as text). A file over the connection's
 * `maxBytes` fails, or with #1600 C7c's *Truncate and warn* keeps its first
 * `maxBytes` bytes, cut back to a whole UTF-8 character, and warns. `bytes` is
 * the UTF-8 size of the `content` returned, as rows mode counts what it kept.
 */
async function doRead(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  input: z.infer<typeof fileReadConfigSchema>,
  signal: AbortSignal,
): Promise<ActivityEvent[]> {
  const r = await resolveOrFail(cfg, input.path, signal);
  if (!r.ok) return [r.event];
  const finalPath = r.path;

  const maxBytes = cfg.maxBytes ?? DEFAULT_MAX_READ_BYTES;
  const read = (content: string, truncated: boolean): ActivityEvent => ({
    type: 'succeeded',
    outputs: { content, path: finalPath, bytes: Buffer.byteLength(content, 'utf8'), truncated },
  });
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(finalPath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) {
      return [failed('permanent', `'${finalPath}' is not a regular file`)];
    }
    if (st.size <= maxBytes) {
      return [read(await fh.readFile({ encoding: 'utf8', signal }), false)];
    }
    // Only an explicit Truncate truncates: Fail is the read a stored node has
    // always had, so anything else keeps it.
    if (input.overLimit !== 'truncate') {
      return [
        failed('permanent', `file is ${st.size} bytes, over the ${maxBytes}-byte read limit`),
      ];
    }
    // Only `buf.subarray(0, got)` is ever read, so the unfilled tail needs no zeroing.
    const buf = Buffer.allocUnsafe(maxBytes);
    let got = 0;
    while (got < maxBytes) {
      signal.throwIfAborted();
      const { bytesRead } = await fh.read(buf, got, maxBytes - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    // A file that shrank under the limit since the stat was read whole.
    const whole = got < maxBytes;
    // `stream: true` holds back a character the cut splits rather than emitting
    // U+FFFD for it; `ignoreBOM` keeps a leading BOM, as `readFile` does.
    const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf.subarray(0, got), {
      stream: !whole,
    });
    if (whole) return [read(content, false)];
    // Sizes and the remedy only, never content. Not "kept N bytes": invalid
    // UTF-8 decodes to U+FFFD, so `bytes` can differ from the bytes read.
    const reason =
      `the file is ${st.size} bytes, over the connection's ${maxBytes}-byte Largest file read; ` +
      'kept the start of it';
    return [{ type: 'warned', code: WARNING_CODES.LOOKUP_TRUNCATED, reason }, read(content, true)];
  } catch (err) {
    return [failFromError(err, signal)];
  } finally {
    await closeQuietly(fh);
  }
}

async function doWrite(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  input: z.infer<typeof fileWriteConfigSchema>,
  signal: AbortSignal,
  tmpSuffix: string,
): Promise<ActivityEvent> {
  const r = await resolveOrFail(cfg, input.path, signal);
  if (!r.ok) return r.event;
  const finalPath = r.path;

  const failure = await atomicReplace(finalPath, tmpSuffix, signal, async (fh) => {
    await fh.writeFile(input.content, { encoding: 'utf8', signal });
  });
  if (failure) return failure;
  return {
    type: 'succeeded',
    outputs: { bytesWritten: Buffer.byteLength(input.content, 'utf8'), path: finalPath },
  };
}

async function doCopy(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  input: z.infer<typeof fileCopyConfigSchema>,
  signal: AbortSignal,
  tmpSuffix: string,
): Promise<ActivityEvent> {
  const resolved = await resolveSourceDest(cfg, input.source, input.dest, signal);
  if (!resolved.ok) return resolved.event;
  const { source: sourcePath, dest: destPath } = resolved;

  // Open the source with `O_NOFOLLOW` (closing the lstat→open symlink TOCTOU
  // where supported) and STREAM it in fixed-size chunks into the atomic temp —
  // so a copy is memory-bounded (no `maxBytes` cap, unlike `file_read`) and
  // never loads a large file whole. `bytesWritten` is the actual copied length.
  let src: Awaited<ReturnType<typeof open>> | undefined;
  let bytesWritten = 0;
  try {
    // Capture the opened handle in a locally-typed const so the closure below
    // keeps its non-null narrowing (TS loses it across the closure boundary);
    // `src` still holds the same handle for `closeQuietly` in `finally`.
    const source = await open(sourcePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    src = source;
    const st = await source.stat();
    if (!st.isFile()) return failed('permanent', `source '${sourcePath}' is not a regular file`);
    const failure = await atomicReplace(destPath, tmpSuffix, signal, async (dst) => {
      bytesWritten = await streamInto(source, dst, signal);
    });
    if (failure) return failure;
    return { type: 'succeeded', outputs: { bytesWritten, source: sourcePath, dest: destPath } };
  } catch (err) {
    return failFromError(err, signal);
  } finally {
    await closeQuietly(src);
  }
}

async function doMove(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  input: z.infer<typeof fileMoveConfigSchema>,
  signal: AbortSignal,
): Promise<ActivityEvent> {
  const resolved = await resolveSourceDest(cfg, input.source, input.dest, signal);
  if (!resolved.ok) return resolved.event;
  const { source: sourcePath, dest: destPath } = resolved;

  // `rename` is atomic and symlink-safe at BOTH ends (it operates on the NAME,
  // never following a link) and — unlike copy — needs no temp. Both ends are
  // root-confined, so no `isFile()` check is needed: a move MAY relocate a whole
  // directory (rename handles that in one op), the deliberate asymmetry with
  // `file_copy` (which is file-only — it has no recursive-copy). It is
  // same-filesystem only: a cross-mount move throws `EXDEV`, which stays
  // `permanent` (the operator composes `file_copy` + `file_delete` for that).
  try {
    await rename(sourcePath, destPath);
    return { type: 'succeeded', outputs: { source: sourcePath, dest: destPath } };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      return failed(
        'permanent',
        `cannot move '${sourcePath}' to '${destPath}' across filesystems (EXDEV); ` +
          `use file_copy + file_delete instead`,
      );
    }
    return failFromError(err, signal);
  }
}

async function doDelete(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  requested: string,
  signal: AbortSignal,
): Promise<ActivityEvent> {
  const r = await resolveOrFail(cfg, requested, signal);
  if (!r.ok) return r.event;
  const finalPath = r.path;

  // `unlink` a single regular file. A missing target (`ENOENT`) is `permanent`,
  // NOT a benign success — the pipeline expected the file, and surfacing its
  // absence is safer than a silent no-op. A directory target fails naturally
  // (`EISDIR`/`EPERM`, platform-dependent, both `permanent`). The target-symlink
  // guard already refused a symlink AT the path, so we never unlink through one.
  try {
    await unlink(finalPath);
    return { type: 'succeeded', outputs: { path: finalPath } };
  } catch (err) {
    return failFromError(err, signal);
  }
}

async function doList(
  cfg: z.infer<typeof fsConnectionConfigSchema>,
  requested: string,
  signal: AbortSignal,
): Promise<ActivityEvent> {
  const r = await resolveOrFail(cfg, requested, signal);
  if (!r.ok) return r.event;
  const finalPath = r.path;

  // NB: `opendir` has no `O_NOFOLLOW` equivalent, so — unlike read/write/copy,
  // which close the lstat→open symlink TOCTOU with `O_NOFOLLOW` — the target-
  // symlink guard here is `resolveWithinRoots`'s `lstat` ALONE. That residual
  // (a concurrent swap of the final component to a symlink between the lstat and
  // the `opendir`) is OUTSIDE the threat model: the pipeline supplies a path
  // STRING, not a concurrent writer with write access to the admin-owned roots.
  //
  // Iterate lazily via `opendir` (never materialising more than `maxEntries`
  // dirents) and STOP at the cap with a `permanent` failure, so a pathological
  // directory cannot produce an unbounded output. Each entry is reported by its
  // raw dirent type — a symlink entry is listed as `symlink`, never followed.
  const maxEntries = cfg.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES;
  const entries: Array<{ name: string; type: ReturnType<typeof direntType> }> = [];
  let dir: Awaited<ReturnType<typeof opendir>> | undefined;
  try {
    dir = await opendir(finalPath);
    for (;;) {
      if (signal.aborted) return failed('cancelled', 'file activity aborted');
      const dirent = await dir.read();
      if (dirent === null) break;
      if (entries.length >= maxEntries) {
        return failed('permanent', `directory has more than the ${maxEntries}-entry list limit`);
      }
      entries.push({ name: dirent.name, type: direntType(dirent) });
    }
    return { type: 'succeeded', outputs: { entries, path: finalPath } };
  } catch (err) {
    return failFromError(err, signal);
  } finally {
    // Manual `read()` loop (not `for await`), so close the handle ourselves on
    // EVERY exit — success, cap-hit `return`, abort, or throw. A close after an
    // already-consumed dir is swallowed.
    try {
      await dir?.close();
    } catch {
      // Already closed / never opened — ignore (never mask the terminal event).
    }
  }
}

/**
 * #1215 M11 slice 2 — WHICH fs reader a dataset gets.
 *
 * An `fs` connection is a store for two dataset kinds now, so this adapter has
 * to CHOOSE rather than having exactly one reader to hand `runCopyActivity`.
 * Four seams need the choice — the address, the describe, the batches, the
 * coercion — and four ternaries would be four places for the fork to drift; one
 * that forgot to branch would read a workbook with the CSV parser and refuse it
 * with a message about a delimiter. So the fork is written ONCE, as a table.
 *
 * `null` for a kind neither reader handles, never a default to `delimited`. A
 * default is the fail-open direction: it would hand a `table` dataset to the
 * CSV reader, which happens to refuse it today by its own kind guard, and would
 * silently do something else the moment that guard's wording or placement
 * changed. The refusal is `notAnFsKind`'s, worded once beside
 * `FS_DATASET_KINDS`.
 *
 * The seam takes the FLAT read record every reader already accepts, and the
 * address resolver is adapted to it here rather than widening the record —
 * `resolveDatasetAddress` is handed a `ResolvedDataset` at dispatch time and
 * the readers are handed a config at activity time, and folding those two
 * shapes together would make each implementation carry the other's fields.
 */
interface FsDatasetRead {
  readonly connectionConfig: Record<string, unknown>;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

interface FsDatasetIo {
  readonly describeColumns: (read: FsDatasetRead) => Promise<readonly string[]>;
  /**
   * #1600 OR41 C8c-2 — Get metadata's Structure `type` for every column: the
   * format's own, as a table's is the store's. A delimited file holds text, so
   * `string`; a sheet declares no column type (its cells are typed one by one),
   * so `''`, as SQLite's undeclared column is.
   */
  readonly structureType: string;
  readonly readBatches: (
    read: FsDatasetRead,
  ) => AsyncGenerator<Record<string, unknown>[], void, undefined>;
  readonly resolveAddress: (args: {
    readonly connectionConfig: Record<string, unknown>;
    readonly dataset: { readonly kind: DatasetKind; readonly config: Record<string, unknown> };
  }) => Promise<DatasetAddress>;
  readonly coercionFor: (datasetConfig: Record<string, unknown>) => CoercionOptions;
}

const DELIMITED_IO: FsDatasetIo = {
  describeColumns: describeDelimitedDatasetColumns,
  structureType: 'string',
  readBatches: readDelimitedDatasetBatches,
  resolveAddress: resolveDelimitedDatasetAddress,
  coercionFor: delimitedCoercionFor,
};

const EXCEL_IO: FsDatasetIo = {
  describeColumns: describeExcelDatasetColumns,
  structureType: '',
  readBatches: readExcelDatasetBatches,
  resolveAddress: resolveExcelDatasetAddress,
  coercionFor: excelCoercionFor,
};

// #1405 OR14 — both JSON kinds through one reader, which tells them apart.
const JSON_IO: FsDatasetIo = {
  describeColumns: describeJsonDatasetColumns,
  // A JSON value carries its own type, one record at a time, as a sheet's cell does.
  structureType: '',
  readBatches: readJsonDatasetBatches,
  resolveAddress: resolveJsonDatasetAddress,
  coercionFor: jsonCoercionFor,
};

// #1405 OR14 — Parquet, read a row group at a time.
const PARQUET_IO: FsDatasetIo = {
  describeColumns: describeParquetDatasetColumns,
  // The file's own column types vary by column; Get metadata reports none here.
  structureType: '',
  readBatches: readParquetDatasetBatches,
  resolveAddress: resolveParquetDatasetAddress,
  coercionFor: parquetCoercionFor,
};

function fsReaderFor(kind: DatasetKind): FsDatasetIo | null {
  if (kind === 'delimited') return DELIMITED_IO;
  if (kind === 'excel') return EXCEL_IO;
  if (kind === 'json' || kind === 'jsonl') return JSON_IO;
  if (kind === 'parquet') return PARQUET_IO;
  return null;
}

/** The chosen reader, or a `permanent` refusal naming the kinds this store does
 * read. Thrown rather than returned, because every consumer below is already
 * inside a path whose failures `copy.ts` maps. */
function requireFsReader(kind: DatasetKind): FsDatasetIo {
  const io = fsReaderFor(kind);
  if (io === null) throw new DatasetIoError('permanent', notAnFsKind(kind));
  return io;
}

export const fsAdapter: ConnectorAdapter = {
  kind: 'fs',
  configSchema: fsConnectionConfigSchema,

  // #1167 — an `fs` connection is now a STORE as well as a file-activity
  // binding, so it owes §2.1's address seam. It is not optional in practice for
  // this adapter: `run/executor.ts` refuses a `copy` whose store cannot say
  // where it lands, rather than dispatching without the record.
  resolveDatasetAddress: (args) => requireFsReader(args.dataset.kind).resolveAddress(args),

  async testConnection(config) {
    const cfg = fsConnectionConfigSchema.safeParse(config);
    if (!cfg.success) {
      return {
        ok: false,
        error: `invalid fs connection config: ${formatZodIssues(cfg.error.issues)}`,
      };
    }
    // A credential-less connector — "test" = every declared root exists and is a
    // directory. Report ALL problems, not just the first, so an operator fixes
    // the whole config in one pass.
    const problems: string[] = [];
    for (const root of cfg.data.roots) {
      try {
        const st = await stat(await realpath(root));
        if (!st.isDirectory()) problems.push(`root '${root}' is not a directory`);
      } catch (err) {
        problems.push(
          `root '${root}' is not accessible: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (problems.length > 0) return { ok: false, error: problems.join('; ') };
    // Real local I/O ran above (each root was stat-ed), so this is liveness.
    return { ok: true, probed: 'liveness' };
  },

  async *runActivity(
    ctx: ActivityContext,
    _secret: string | null,
    _secretFields?: Readonly<Record<string, string>>,
    // #1196 — the SINK's plaintext credential (M1 #1104's fourth argument). An
    // `fs` source writing into a postgres sink needs it, and this adapter is the
    // one running. Never placed in `ctx` or an event.
    sinkSecret?: string | null,
  ): AsyncIterable<ActivityEvent> {
    const cfg = fsConnectionConfigSchema.safeParse(ctx.connectionConfig);
    if (!cfg.success) {
      yield failed(
        'permanent',
        `invalid fs connection config: ${formatZodIssues(cfg.error.issues)}`,
      );
      return;
    }
    if (ctx.signal.aborted) {
      yield failed('cancelled', abortedReason(ctx.activityType));
      return;
    }

    // #1600 OR41 C1a — Copy · Files as-is. Its own arm: it reads no dataset
    // and shares nothing with the rows copy below but the connection.
    if (ctx.activityType === COPY_FILES_ACTIVITY_TYPE) {
      // #1404 OR13 S3d, S4e — a sink on an object store is the cross-store copy's.
      if (ctx.sink?.kind === 's3' || ctx.sink?.kind === 'azure_blob') {
        yield* runRemoteFilesCopy(ctx, { kind: 'fs', config: cfg.data }, sinkSecret ?? null);
        return;
      }
      yield* runFilesCopy(ctx, cfg.data);
      return;
    }

    // #1167 M7 slice 3 — the `copy` arm: `fs` as the SOURCE store of a
    // heterogeneous copy. Everything store-agnostic (the dispatch schema, the
    // refusal ladder, the counters and the failure mapping) is `copy.ts`'s;
    // this branch supplies only the halves that are the filesystem's.
    //
    // Placed AFTER the connection-config parse and the abort check. That is
    // `sqlite.ts`'s store arm in SPIRIT and not to the line — its copy branch is
    // the first thing `runActivity` tests and it has no pre-dispatch abort check
    // at all, which is a pre-existing gap on that adapter rather than a shape to
    // copy. The ladder-order argument in `copy.ts` is about `refuseSink` — a rung
    // that must not pre-empt the two preconditions above it — and does not
    // extend to the store's own config:
    // a bad `fs` config is this adapter's to report, and an already-cancelled
    // copy should not pay a `realpath` on a wedged mount before anything says
    // so. `cfg.data` is deliberately NOT threaded into the reader below; §8
    // requires it to re-validate at dispatch, and handing it a pre-parsed
    // config would make that re-validation a claim rather than a check.
    // #1221 M12 slice 2 — the READ half, built ONCE and shared by the two
    // activities that read a dataset. `copy` spreads it and adds its sink-only
    // members; `lookup` takes it whole. Written this way rather than as two
    // literals so the two arms cannot drift: a reader change that reached only
    // one of them would be a lookup and a copy disagreeing about what the same
    // dataset contains.
    //
    // #1215 — all three members go through the SAME fork, so a copy cannot
    // describe a workbook with one reader and scan it with the other. `cfg.data`
    // is deliberately not threaded in: §8 requires the reader to re-validate at
    // dispatch, and handing it a pre-parsed config would make that
    // re-validation a claim rather than a check.
    const readOf = (
      dataset: ResolvedDataset,
      signal: AbortSignal | undefined,
      batchRows?: number,
    ) => ({
      connectionConfig: ctx.connectionConfig,
      datasetKind: dataset.kind,
      datasetConfig: dataset.config,
      ...(signal === undefined ? {} : { signal }),
      ...(batchRows === undefined ? {} : { batchRows }),
    });
    const source: SourceIo = {
      sourceCoercion: (dataset) => requireFsReader(dataset.kind).coercionFor(dataset.config),
      readBatches: ({ dataset, signal, batchRows }) =>
        requireFsReader(dataset.kind).readBatches(readOf(dataset, signal, batchRows)),
    };

    if (ctx.activityType === COPY_ACTIVITY_TYPE) {
      yield* runCopyActivity(ctx, {
        ...source,
        // #1196 — ONE rung, shared, derived from the CATALOG's
        // `sinkConnectionKinds` rather than a literal, so the sentence follows
        // the catalog rather than restating one store's name. As of #1405 the
        // sink may be sqlite, postgres, or a file (`file-sink.ts`).
        refuseSink: refuseForeignSink,
        describeSource: ({ dataset, signal }) =>
          requireFsReader(dataset.kind).describeColumns(readOf(dataset, signal)),
        // Dispatched by SINK KIND (#1196). Parsed from `ctx.sink` inside, never
        // from this adapter's own connection: the sink is a different store,
        // even when it is another file connection.
        writeRows: ({
          dataset,
          connection,
          columns,
          columnTypes,
          nullOnError,
          mode,
          keyColumns,
          preCopyScript,
          autoCreate,
          onRowRejected,
          verifyBeforeCommit,
          onBatch,
          batches,
          signal,
        }) =>
          writeRowsToSink(
            {
              dataset,
              connection,
              sinkSecret: sinkSecret ?? null,
              columns,
              columnTypes,
              nullOnError,
              mode,
              keyColumns,
              preCopyScript,
              autoCreate,
              onRowRejected,
              verifyBeforeCommit,
              onBatch,
              signal,
            },
            batches,
          ),
      });
      return;
    }

    // #1221 — `lookup` reads the same file through the same reader and writes
    // nowhere. No `refuseSink` and no `describeSource`: it binds no sink, and it
    // declares no mapping for §7's drift gate to check one against.
    if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
      yield* runLookupActivity(ctx, source);
      return;
    }

    if (ctx.activityType === FILE_READ_ACTIVITY_TYPE) {
      const input = fileReadConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_read activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield* await doRead(cfg.data, input.data, ctx.signal);
      return;
    }

    if (ctx.activityType === FILE_WRITE_ACTIVITY_TYPE) {
      const input = fileWriteConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_write activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield await doWrite(cfg.data, input.data, ctx.signal, makeTmpSuffix(ctx));
      return;
    }

    if (ctx.activityType === FILE_COPY_ACTIVITY_TYPE) {
      const input = fileCopyConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_copy activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      // Same atomic temp+rename as file_write (copy writes to a `dest`-sibling temp).
      yield await doCopy(cfg.data, input.data, ctx.signal, makeTmpSuffix(ctx));
      return;
    }

    if (ctx.activityType === FILE_MOVE_ACTIVITY_TYPE) {
      const input = fileMoveConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_move activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield await doMove(cfg.data, input.data, ctx.signal);
      return;
    }

    // #1600 OR41 C9a — Delete (`fs-delete.ts`).
    if (ctx.activityType === DELETE_ACTIVITY_TYPE) {
      const input = deleteConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid delete activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield* runDelete(cfg.data, input.data, ctx.signal, makeTmpSuffix(ctx));
      return;
    }

    if (ctx.activityType === FILE_DELETE_ACTIVITY_TYPE) {
      const input = fileDeleteConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_delete activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield await doDelete(cfg.data, input.data.path, ctx.signal);
      return;
    }

    if (ctx.activityType === FILE_LIST_ACTIVITY_TYPE) {
      const input = fileListConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid file_list activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      yield await doList(cfg.data, input.data.path, ctx.signal);
      return;
    }

    if (ctx.activityType === GET_METADATA_ACTIVITY_TYPE) {
      const input = getMetadataConfigSchema.safeParse(ctx.input);
      if (!input.success) {
        yield failed(
          'permanent',
          `invalid get_metadata activity config: ${formatZodIssues(input.error.issues)}`,
        );
        return;
      }
      // C8c — a path, and only a path's fields: the config cannot see the kind.
      // C8c-2 — or a delimited or Excel dataset, and a file's fields.
      const { path } = input.data;
      const dataset = ctx.datasets?.source;
      // The executor's connection check keeps a table off a file system, and its
      // address step has already run this reader fork; re-stated first, so a
      // wrong kind is named as one rather than as a wrong field.
      const io = dataset === undefined ? undefined : fsReaderFor(dataset.kind);
      if (dataset !== undefined && io === null) {
        yield failed('permanent', notAnFsKind(dataset.kind));
        return;
      }
      const issue = getMetadataKindIssue(input.data, 'fs', dataset !== undefined);
      if (issue !== undefined) {
        yield failed('permanent', issue);
        return;
      }
      if (dataset !== undefined && io) {
        // Parameter overrides are merged in already; the reader re-validates
        // the whole config again when the columns are read.
        const target = DATASET_CONFIG_SCHEMAS[dataset.kind].safeParse(dataset.config);
        const datasetPath = target.success ? target.data['path'] : undefined;
        if (!target.success || typeof datasetPath !== 'string') {
          yield failed(
            'permanent',
            target.success
              ? `the ${dataset.kind} dataset names no path`
              : `invalid ${dataset.kind} dataset config: ${formatZodIssues(target.error.issues)}`,
          );
          return;
        }
        yield await doGetMetadata(
          cfg.data,
          { ...input.data, path: datasetPath },
          ctx.signal,
          async () =>
            (await io.describeColumns(readOf(dataset, ctx.signal))).map((name) => ({
              name,
              type: io.structureType,
            })),
        );
        return;
      }
      // `getMetadataKindIssue` has refused a missing path; never end silently.
      if (path === undefined) {
        yield failed(
          'permanent',
          'File or folder path, or a delimited or Excel dataset chosen on Source, is required on a file system connection',
        );
        return;
      }
      yield await doGetMetadata(cfg.data, { ...input.data, path }, ctx.signal);
      return;
    }

    // The registry bound this adapter (by connection kind) but the node's activity
    // type is not one `fs` serves — a catalog/routing defect, never a config
    // mistake. Fail loud rather than silently no-op.
    yield failed('permanent', `the fs connector does not handle activity '${ctx.activityType}'`);
  },
};
