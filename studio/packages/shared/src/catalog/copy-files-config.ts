import { z } from 'zod';
import { optionTitles, presented, singleLine } from '../schemas/field-presentation.js';
import { instant, modifiedWindowIssue, wildcardIssue } from './file-selection.js';
import { DELETE_MAX_CONCURRENT } from './delete-config.js';
import {
  sessionLogConfigFields,
  sessionLogConnectionFolderField,
  sessionLogModeField,
  sessionLogIssues,
} from './session-log.js';

/**
 * #1600 OR41 C1a — the config of Copy in **Files as-is** mode (activity
 * catalogue §4.1): bytes copied from one `fs` connection to another, no
 * parsing, no mapping. ADF's equivalent is a Copy over a Binary dataset.
 * #1404 OR13 S3d, S4e — either end may be an `s3` or `azure_blob` connection,
 * where the paths are keys under its prefix (`remote-files-copy.ts`).
 *
 * It is its own catalog type (`copy_files`) under the ONE Copy palette item,
 * and the dock's *Copy* toggle switches a node between the two. Two types
 * rather than one type with a mode field, because everything that decides how
 * a node binds (its connection kinds, whether it addresses datasets, its tabs
 * and its output contract) is read from the catalog BY TYPE in a dozen places,
 * and a mode field would have had to be threaded into every one of them. The
 * node's `type` in the JSON is what the toggle sets, so the form still sets
 * nothing the JSON does not show.
 *
 * Flat fields, not nested `source`/`sink` objects, so the dock draws each as a
 * labelled control on its tab. Paths follow `file_copy`'s rule: absolute, or
 * relative to the connection's first allowed folder.
 */

const pathTypeSchema = z.enum(['file', 'folder', 'list', 'inline']);
const afterCopySchema = z.enum(['keep', 'delete', 'move']);
const copyBehaviorSchema = z.enum(['preserve', 'flatten', 'merge']);
const ifExistsSchema = z.enum(['overwrite', 'skip', 'fail']);

export type CopyFilesPathType = z.infer<typeof pathTypeSchema>;
export type CopyFilesAfterCopy = z.infer<typeof afterCopySchema>;
export type CopyFilesBehavior = z.infer<typeof copyBehaviorSchema>;
export type CopyFilesIfExists = z.infer<typeof ifExistsSchema>;

/**
 * #1600 OR41 C6f-2 — the most files a Copy · Files as-is copies at once (ADF's
 * `parallelCopies` takes any integer from 1). Delete's bound, one number for
 * both: Node's file calls share a small thread pool, so more rarely helps.
 */
export const COPY_MAX_PARALLEL_COPIES = DELETE_MAX_CONCURRENT;

/**
 * #1600 OR41 C6f-3 — ADF's `parallelCopies`, ONE field for both Copy modes:
 * files as-is copies that many files at once (C6f-2), a rows Copy reads that
 * many partitions at once (C6f-3). Only the help differs, because what is
 * parallel differs. 1 when absent, not ADF's Auto, so a node saved before
 * either slice copies as it did.
 */
export const parallelCopiesField = (description: string) =>
  presented(z.number().int().min(1).max(COPY_MAX_PARALLEL_COPIES).default(1), {
    title: 'Degree of copy parallelism',
    dynamic: true,
    description,
  });

/**
 * #1600 OR41 C5a — catalogue §4.1's Load: Full reads every source row,
 * Incremental only the rows above the old watermark. C5b — on a Files as-is
 * copy, Incremental reads only the files changed since the last successful
 * copy. Defined here, beside the Files as-is config, because the rows Copy's
 * config imports this module.
 */
export const COPY_LOAD_OPTIONS = ['full', 'incremental'] as const;
export const copyLoadSchema = z.enum(COPY_LOAD_OPTIONS);

/**
 * Load stays literal in both Copy modes: it decides which fields apply and
 * whether studio stores a watermark.
 */
export function copyLoadLiteralIssue(
  load: unknown,
): { readonly field: string; readonly message: string } | undefined {
  return typeof load === 'string' && load.includes('${')
    ? { field: 'load', message: 'Load stays literal, because it decides which fields apply' }
    : undefined;
}

/**
 * #1600 OR41 C5b — a Files as-is copy's Load Incremental, *Modified since last
 * successful run*. Studio sets the modified window itself, so the explicit
 * Modified between (Load Full's) is refused beside it, and so are a Merge (its
 * one file would hold only the files changed since the last run, losing under
 * Overwrite or never adding under Skip the earlier ones) and a Flatten (below). Read from the raw
 * config too, at save, where a `${}` Load would otherwise wait for dispatch.
 */
export function copyFilesIncrementalIssues(
  config: Record<string, unknown>,
): readonly { readonly field: string; readonly message: string }[] {
  const load = config['load'] ?? 'full';
  const literal = copyLoadLiteralIssue(load);
  if (literal !== undefined) return [literal];
  if (load !== 'incremental') return [];
  const issues: { field: string; message: string }[] = [];
  for (const field of ['modifiedStart', 'modifiedEnd'] as const) {
    if (config[field] !== undefined) {
      issues.push({
        field,
        message:
          'Load Incremental sets the modified window itself; for an explicit Modified between, set Load to Full',
      });
    }
  }
  // Flatten names each file by its name alone, and a later run sees only its
  // own files: `b/x.csv` would overwrite the `a/x.csv` an earlier run wrote,
  // a clash Load Full refuses because it sees both.
  if (config['copyBehavior'] === 'merge' || config['copyBehavior'] === 'flatten') {
    issues.push({
      field: 'copyBehavior',
      message:
        config['copyBehavior'] === 'merge'
          ? 'a merge under Load Incremental would hold only the files changed since the last run; set Copy behaviour to Preserve hierarchy, or Load to Full'
          : 'flattening under Load Incremental could overwrite a file an earlier run copied from another folder under the same name; set Copy behaviour to Preserve hierarchy, or Load to Full',
    });
  }
  return issues;
}

const IN_ROOTS = "Absolute, or relative to the connection's first allowed folder.";

/**
 * #1600 OR41 C2a — the path types that read files from the source connection.
 * Inline content reads none: it writes its Content box as one file (catalogue
 * §4.1's Inline source, the retired Write file), so every field about source
 * files applies to these only.
 */
export const COPY_FILES_FILE_SOURCES = [
  'file',
  'folder',
  'list',
] as const satisfies readonly z.infer<typeof pathTypeSchema>[];

export const copyFilesConfigSchema = z
  .object({
    pathType: presented(pathTypeSchema.default('folder'), {
      title: 'Path type',
      dynamic: true,
      description:
        'File copies one file. Folder copies the files in a folder that match the wildcard. File list copies the files named in a text file. Inline content writes the Content box as one file.',
      options: optionTitles(pathTypeSchema, {
        file: 'File',
        folder: 'Folder',
        list: 'File list',
        inline: 'Inline content',
      }),
    }),
    // C2a — optional, because Inline content reads no source path; the
    // superRefine still requires it for File, Folder and File list.
    sourcePath: presented(singleLine(z.string()).min(1).optional(), {
      title: 'Source path',
      dynamic: true,
      description: `The file, or the folder to copy from. With a file list, the folder its paths are relative to. ${IN_ROOTS}`,
    }),
    // #1600 OR41 C2a — catalogue §4.1's Inline source: text written as it is,
    // as UTF-8, the retired Write file's `content`. Empty writes an empty file,
    // as Write file did. Multi-line, and dynamic content like any text field.
    content: presented(z.string().optional(), {
      title: 'Content',
      dynamic: true,
      description:
        "Inline content only. The text to write, as UTF-8, to the file named under Sink. It may hold dynamic content, such as an earlier activity's output.",
    }),
    wildcard: presented(singleLine(z.string()).min(1).default('*'), {
      title: 'Wildcard',
      dynamic: true,
      description:
        'Folder only. Matches file names: * is any run of characters, ? is one character.',
    }),
    fileListPath: presented(singleLine(z.string()).min(1).optional(), {
      title: 'File list path',
      dynamic: true,
      description: `File list only. A text file with one path per line, relative to the source path. ${IN_ROOTS}`,
    }),
    recursive: presented(z.boolean().default(true), {
      title: 'Include subfolders',
      dynamic: true,
      description: 'Folder only. Also copies matching files in every subfolder.',
    }),
    // #1600 OR41 C5b — catalogue §4.1's Load, first on the Source tab. ADF's
    // Copy Data tool calls it *Incremental load: LastModifiedDate*
    // (https://learn.microsoft.com/azure/data-factory/tutorial-incremental-copy-lastmodified-copy-data-tool).
    load: presented(copyLoadSchema.default('full'), {
      title: 'Load',
      dynamic: { literalOnly: 'It decides which fields apply.' },
      description:
        'Incremental copies only the files created, changed or moved in since the last ' +
        'successful run; the first run copies every file. Each source and sink folder ' +
        'keeps its own time, so a sink folder that changes on every run copies every file.',
      options: optionTitles(copyLoadSchema, { full: 'Full', incremental: 'Incremental' }),
    }),
    modifiedStart: instant(
      'Modified from',
      'Only files last modified at or after this UTC time, e.g. 2026-10-13T00:00:00Z.',
    ),
    modifiedEnd: instant('Modified before', 'Only files last modified before this UTC time.'),
    afterCopy: presented(afterCopySchema.default('keep'), {
      title: 'After copy',
      dynamic: true,
      description:
        'What happens to each source file once it is copied. Delete and Move need writes allowed on the source connection.',
      options: optionTitles(afterCopySchema, {
        keep: 'Keep source',
        delete: 'Delete source',
        move: 'Move source to',
      }),
    }),
    moveTo: presented(singleLine(z.string()).min(1).optional(), {
      title: 'Move to',
      dynamic: true,
      description: `Move only. The folder each source file moves to, keeping its subfolders. ${IN_ROOTS}`,
    }),
    sinkFolder: presented(singleLine(z.string()).min(1).optional(), {
      title: 'Sink folder',
      dynamic: true,
      description: `The folder files are written to. Empty means the connection's first allowed folder. ${IN_ROOTS}`,
    }),
    sinkFileName: presented(singleLine(z.string()).min(1).optional(), {
      title: 'File name',
      dynamic: true,
      description:
        'For one file or a merge: the name to write, which may include subfolders. Empty keeps the source name.',
    }),
    copyBehavior: presented(copyBehaviorSchema.default('preserve'), {
      title: 'Copy behaviour',
      dynamic: true,
      description:
        'Preserve keeps the source subfolders, Flatten writes every file into the folder, Merge joins every file into one.',
      options: optionTitles(copyBehaviorSchema, {
        preserve: 'Preserve hierarchy',
        flatten: 'Flatten',
        merge: 'Merge into one file',
      }),
    }),
    ifExists: presented(ifExistsSchema.default('overwrite'), {
      title: 'If file exists',
      dynamic: true,
      options: optionTitles(ifExistsSchema, {
        overwrite: 'Overwrite',
        skip: 'Skip',
        fail: 'Fail',
      }),
    }),
    // #1600 OR41 C6d-2 — ADF's `skipErrorFile.fileMissing` and `.fileForbidden`,
    // Settings · Fault tolerance, with ADF's defaults. As in ADF they apply only
    // when the source names several files (a folder or a file list); one file
    // fails whatever they say. Literal, like every boolean today (OR38 #1573).
    skipMissingFiles: presented(z.boolean().default(true), {
      title: 'Skip missing files',
      dynamic: true,
      description:
        'Folder or file list only. Skips and logs a file or subfolder removed by someone else during the copy, instead of failing. A file-list line naming a file that is not there still fails.',
    }),
    skipForbiddenFiles: presented(z.boolean().default(false), {
      title: 'Skip forbidden files',
      dynamic: true,
      description:
        'Folder or file list only. Skips and logs a file or subfolder the connection is not permitted to read, instead of failing.',
    }),
    // #1600 OR41 C6e-2 — ADF's `validateDataConsistency` for binary files
    // (https://learn.microsoft.com/azure/data-factory/copy-activity-data-consistency),
    // the rows Copy's key (C6e-1), and `skipErrorFile.dataInconsistency`. As in
    // ADF, only with Preserve hierarchy, and the skip only with the check. Its
    // title is not the rows Copy's *Verify after copy*, which would hold this
    // mode's *After copy* (`activity-labels.test.ts`).
    validateDataConsistency: presented(z.boolean().default(false), {
      title: 'Verify copied files',
      dynamic: true,
      description:
        'Checks that each file did not change while it was copied, and that the file ' +
        'written is the size read. If not, the copy fails and that file is not written. ' +
        'Preserve hierarchy only.',
    }),
    skipInconsistentFiles: presented(z.boolean().default(false), {
      title: 'Skip inconsistent files',
      dynamic: true,
      description:
        'Folder or file list, with Verify copied files. Skips and logs a file that changed ' +
        'while it was copied, instead of failing.',
    }),
    // #1600 OR41 C6b — the Settings tab's Session log, a rows Copy's field (C6a).
    logLevel: sessionLogConfigFields.logLevel,
    // C6c-1a — Write to the run log or a folder on the log connection.
    logTo: sessionLogConfigFields.logTo,
    logFolder: sessionLogConnectionFolderField,
    // C6c-2 — Reliable or Best effort, for a folder log.
    logMode: sessionLogModeField,
    // #1600 OR41 C6f-2 — ADF's `parallelCopies` between file stores: parallel by
    // file. 1 when absent, not ADF's Auto, so a node saved before C6f-2 copies
    // as it did, one file at a time and with its log lines in order.
    parallelCopies: parallelCopiesField(
      `How many files are copied at once, 1 to ${COPY_MAX_PARALLEL_COPIES}. A merge writes one file, so it copies one at a time.`,
    ),
  })
  .superRefine((cfg, ctx) => {
    // Every rule here refuses a config that would do something other than what
    // it says, or nothing at all, rather than quietly ignoring a field. (Fields
    // with a default, like Include subfolders, cannot tell "set" from "left".)
    // A `${}` value is decided at dispatch, so a rule reading one skips it.
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message });
    const separator = wildcardIssue(cfg.wildcard);
    if (separator !== undefined) issue('wildcard', separator);
    sessionLogIssues(cfg, issue);
    // C2a — Inline content writes its Content as one file; the rest of this
    // refine reads a files source, so an inline config is checked here alone.
    if (cfg.pathType === 'inline') {
      inlineContentIssues(cfg, issue);
      return;
    }
    if (cfg.sourcePath === undefined) {
      issue('sourcePath', 'a file, folder or file list copy needs a source path');
    }
    if (cfg.content !== undefined) {
      issue('content', 'Content is only written when the path type is Inline content');
    }
    if (cfg.pathType !== 'folder' && cfg.wildcard !== '*') {
      issue('wildcard', 'a wildcard is only read when the path type is Folder');
    }
    for (const found of copyFilesIncrementalIssues(cfg)) issue(found.field, found.message);
    const window = modifiedWindowIssue(cfg.modifiedStart, cfg.modifiedEnd);
    if (window !== undefined) issue('modifiedEnd', window);
    if (cfg.pathType === 'list' && cfg.fileListPath === undefined) {
      issue('fileListPath', 'a file list needs a file list path');
    }
    if (cfg.pathType !== 'list' && cfg.fileListPath !== undefined) {
      issue('fileListPath', 'a file list path is only read when the path type is File list');
    }
    if (cfg.afterCopy === 'move' && cfg.moveTo === undefined) {
      issue('moveTo', 'moving the source needs a folder to move it to');
    }
    if (cfg.afterCopy !== 'move' && cfg.moveTo !== undefined) {
      issue('moveTo', 'a move-to folder is only used when After copy is Move source to');
    }
    // C6d-2 — Skip missing files is on by default, so it cannot be told apart
    // here; Skip forbidden files is off by default, so asking for it on one file
    // is a request the copy would not honour.
    if (cfg.pathType === 'file' && cfg.skipForbiddenFiles) {
      issue(
        'skipForbiddenFiles',
        'skipping a forbidden file needs a folder or a file list; one file fails instead',
      );
    }
    // C6e-2 — ADF verifies binary files only with Preserve hierarchy, and
    // skips an inconsistent one only when it verifies.
    if (
      cfg.validateDataConsistency &&
      (cfg.copyBehavior === 'flatten' || cfg.copyBehavior === 'merge')
    ) {
      issue(
        'validateDataConsistency',
        'verifying a files copy needs Copy behaviour Preserve hierarchy',
      );
    }
    if (cfg.skipInconsistentFiles && !cfg.validateDataConsistency) {
      issue(
        'skipInconsistentFiles',
        'skipping an inconsistent file needs Verify copied files, which finds it',
      );
    }
    if (cfg.pathType === 'file' && cfg.skipInconsistentFiles) {
      issue(
        'skipInconsistentFiles',
        'skipping an inconsistent file needs a folder or a file list; one file fails instead',
      );
    }
    // C6f-2 — ADF: a merge "can't take advantage of file-level parallelism".
    if (cfg.copyBehavior === 'merge' && cfg.parallelCopies > 1) {
      issue(
        'parallelCopies',
        'a merge writes one file, so it copies one at a time; leave Degree of copy parallelism at 1',
      );
    }
    if (cfg.copyBehavior === 'merge') {
      if (cfg.pathType === 'file') {
        issue(
          'copyBehavior',
          'merging needs a folder or a file list; one file has nothing to merge',
        );
      }
      if (cfg.sinkFileName === undefined) {
        issue('sinkFileName', 'merging into one file needs its file name');
      }
    } else if (cfg.pathType !== 'file' && cfg.sinkFileName !== undefined) {
      issue(
        'sinkFileName',
        'a file name is only used for one file or a merge; each copied file keeps its own name',
      );
    }
  });

export type CopyFilesConfig = z.infer<typeof copyFilesConfigSchema>;

/**
 * #1600 OR41 C2a — an Inline content copy writes one file and reads none, so
 * every setting about source files is refused rather than ignored, and the
 * File name is required, since there is no source name to keep. Copy
 * behaviour and Degree of copy parallelism are left alone, as on one File:
 * Preserve and Flatten both write the one file, and one file copies once.
 */
function inlineContentIssues(
  cfg: CopyFilesConfig,
  issue: (field: string, message: string) => void,
): void {
  if (cfg.content === undefined) issue('content', 'an inline copy needs its content');
  if (cfg.sinkFileName === undefined) {
    issue('sinkFileName', 'an inline copy needs the file name to write');
  }
  if (cfg.sourcePath !== undefined) {
    issue('sourcePath', 'an inline copy reads no source path; clear it, or pick another path type');
  }
  if (cfg.wildcard !== '*')
    issue('wildcard', 'a wildcard is only read when the path type is Folder');
  if (cfg.fileListPath !== undefined) {
    issue('fileListPath', 'a file list path is only read when the path type is File list');
  }
  if (cfg.load !== 'full') {
    issue('load', 'an inline copy has no files to compare, so its Load is Full');
  }
  for (const field of ['modifiedStart', 'modifiedEnd'] as const) {
    if (cfg[field] !== undefined) {
      issue(field, 'an inline copy has no modified time to select by');
    }
  }
  if (cfg.afterCopy !== 'keep') {
    issue('afterCopy', 'an inline copy has no source file to delete or move');
  }
  if (cfg.afterCopy !== 'move' && cfg.moveTo !== undefined) {
    issue('moveTo', 'a move-to folder is only used when After copy is Move source to');
  }
  if (cfg.copyBehavior === 'merge') {
    issue('copyBehavior', 'merging needs a folder or a file list; inline content is one file');
    if (cfg.parallelCopies > 1) {
      issue(
        'parallelCopies',
        'a merge writes one file, so it copies one at a time; leave Degree of copy parallelism at 1',
      );
    }
  }
  if (cfg.skipForbiddenFiles) {
    issue(
      'skipForbiddenFiles',
      'skipping a forbidden file needs a folder or a file list; inline content has none',
    );
  }
  if (cfg.validateDataConsistency) {
    issue(
      'validateDataConsistency',
      'an inline copy has no source file to verify the written file against',
    );
  }
  if (cfg.skipInconsistentFiles) {
    issue(
      'skipInconsistentFiles',
      'skipping an inconsistent file needs a folder or a file list; inline content has none',
    );
  }
}
