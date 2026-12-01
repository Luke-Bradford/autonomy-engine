import { z } from 'zod';
import { optionTitles, presented, singleLine } from '../schemas/field-presentation.js';
import { bindsSourceDataset } from '../schemas/dataset.js';
import { instant, modifiedWindowIssue, wildcardIssue } from './file-selection.js';

/**
 * #1600 OR41 C8a — Get metadata's config (catalogue §4.3), the SINGLE SOURCE OF
 * TRUTH read by the catalog entry and the adapters' dispatch arms, as the
 * `file_*` shapes in `fs-activity-config.ts` are.
 *
 * The field names are ADF's
 * (https://learn.microsoft.com/azure/data-factory/control-flow-get-metadata-activity).
 * C8a is the file system half; C8c adds a database table's fields. Which fields
 * a node may tick depends on its connection's kind
 * ({@link GET_METADATA_FIELDS_BY_CONNECTION_KIND}), which the config alone
 * cannot see, so the adapters refuse the rest at dispatch
 * ({@link getMetadataKindIssue}) and the editor offers only the kind's own.
 */
export const GET_METADATA_FS_FIELDS = [
  'exists',
  'itemName',
  'itemType',
  'size',
  'created',
  'lastModified',
  'contentMD5',
  'childItems',
] as const;
/**
 * C8c — a database table's fields. Row count is a studio addition; ADF offers
 * Exists, Structure and Column count for a table.
 */
export const GET_METADATA_TABLE_FIELDS = [
  'exists',
  'structure',
  'columnCount',
  'rowCount',
] as const;
/**
 * C8c-2 — a delimited or Excel dataset's fields: its file's, without Child items
 * (a dataset names one file, never a folder to list), and its columns.
 */
export const GET_METADATA_FILE_DATASET_FIELDS = [
  'exists',
  'itemName',
  'itemType',
  'size',
  'created',
  'lastModified',
  'contentMD5',
  'structure',
  'columnCount',
] as const;
/** Every field, in the order the tick boxes are drawn and the array is written. */
export const GET_METADATA_FIELDS = [
  ...GET_METADATA_FS_FIELDS,
  'structure',
  'columnCount',
  'rowCount',
] as const;
export type GetMetadataField = (typeof GET_METADATA_FIELDS)[number];

/**
 * The fields each connection kind can answer (the catalog's field options). On
 * a file system that is a path's and a file dataset's together: which of the two
 * the node reads is checked at save ({@link getMetadataNodeIssue}) and dispatch.
 */
export const GET_METADATA_FIELDS_BY_CONNECTION_KIND = {
  fs: [...GET_METADATA_FS_FIELDS, 'structure', 'columnCount'],
  sqlite: GET_METADATA_TABLE_FIELDS,
  postgres: GET_METADATA_TABLE_FIELDS,
  // #1406 OR15 S4b — a mysql table, as a postgres one.
  mysql: GET_METADATA_TABLE_FIELDS,
  // #1404 OR13 S3c — an object or folder on S3 answers what a file system path
  // does, and a delimited dataset there its columns.
  s3: [...GET_METADATA_FS_FIELDS, 'structure', 'columnCount'],
  // #1404 OR13 S4d — and a blob or folder on Azure Blob storage.
  azure_blob: [...GET_METADATA_FS_FIELDS, 'structure', 'columnCount'],
} as const satisfies Record<string, readonly GetMetadataField[]>;
type GetMetadataConnectionKind = keyof typeof GET_METADATA_FIELDS_BY_CONNECTION_KIND;

/**
 * Every field output `null`: the one fixed contract each store fills in, so a
 * new field reaches the file system and the databases alike.
 */
export function emptyGetMetadataFields(): Record<GetMetadataField, unknown> {
  return Object.fromEntries(GET_METADATA_FIELDS.map((f) => [f, null])) as Record<
    GetMetadataField,
    unknown
  >;
}

const fieldSchema = z.enum(GET_METADATA_FIELDS);
export const GET_METADATA_FIELD_TITLES = optionTitles(fieldSchema, {
  exists: 'Exists',
  itemName: 'Item name',
  itemType: 'Item type',
  size: 'Size',
  created: 'Created',
  lastModified: 'Last modified',
  contentMD5: 'Content MD5',
  childItems: 'Child items',
  structure: 'Structure',
  columnCount: 'Column count',
  rowCount: 'Row count',
});

const childTypeSchema = z.enum(['all', 'files', 'folders']);

/**
 * #1600 OR41 C8d — *Wait until* (catalogue §4.3), ADF's Validation activity
 * (https://learn.microsoft.com/azure/data-factory/control-flow-validation-activity):
 * re-check on a durable timer until the path holds the condition. `off` reads
 * once, as before C8d. ADF's `sleep` and `timeout` are *Check every* and *Give
 * up after*, with ADF's defaults (10 s, 12 h) and ADF's 7-day ceiling.
 */
export const GET_METADATA_WAIT_UNTIL = ['off', 'exists', 'nonEmpty', 'minimumSize'] as const;
type GetMetadataWaitUntil = (typeof GET_METADATA_WAIT_UNTIL)[number];
const waitUntilSchema = z.enum(GET_METADATA_WAIT_UNTIL);
export const WAIT_UNTIL_CHECK_EVERY_DEFAULT = 10;
export const WAIT_UNTIL_GIVE_UP_DEFAULT = 12 * 3600;
const WAIT_UNTIL_GIVE_UP_MAX = 7 * 24 * 3600;
/**
 * The most checks one Wait until may make (*Give up after* / *Check every*).
 * Every check is a dispatch on the run's log, and each alarm re-reads that log,
 * so the count is bounded. ADF's defaults make 4,320.
 */
export const MAX_WAIT_UNTIL_CHECKS = 5000;

/** C8d-2b — what a table can be waited for: it exists, or it holds a row. */
const TABLE_WAIT_UNTIL = [
  'off',
  'exists',
  'nonEmpty',
] as const satisfies readonly GetMetadataWaitUntil[];

/**
 * C8d-2b — the Wait until choices each connection kind can answer (the catalog's
 * field options, and the dispatch refusal in {@link getMetadataKindIssue}). A
 * table waits until it exists or holds a row; a size is a file's.
 */
export const GET_METADATA_WAIT_UNTIL_BY_CONNECTION_KIND = {
  fs: GET_METADATA_WAIT_UNTIL,
  sqlite: TABLE_WAIT_UNTIL,
  postgres: TABLE_WAIT_UNTIL,
  mysql: TABLE_WAIT_UNTIL,
  s3: GET_METADATA_WAIT_UNTIL,
  azure_blob: GET_METADATA_WAIT_UNTIL,
} as const satisfies Record<GetMetadataConnectionKind, readonly GetMetadataWaitUntil[]>;

export const getMetadataConfigSchema = z
  .object({
    // C8c — optional, because a database table is chosen on the Source tab (a
    // saved table dataset or an inline Table), never by a path: one way to name
    // a table (C1q). A file system connection still needs it, refused at
    // dispatch by `getMetadataKindIssue`.
    path: presented(singleLine(z.string()).min(1).optional(), {
      title: 'File or folder path',
      dynamic: true,
      description:
        "Absolute, or relative to the connection's first allowed folder. Leave empty to read a delimited or Excel dataset chosen as Source dataset instead.",
    }),
    // An array of enum members, so a `${}` can never be one: the ticks decide
    // which outputs are filled, and stay literal as ADF's checkbox grid does.
    fieldList: presented(z.array(fieldSchema).min(1, 'tick at least one field'), {
      title: 'Field list',
      dynamic: true,
      description:
        "Each ticked field fills the output of the same name; the rest are null. With Exists ticked, a missing path or dataset file gives false instead of failing. A file's Structure and Column count are read through its dataset.",
      options: GET_METADATA_FIELD_TITLES,
    }),
    childFilter: presented(singleLine(z.string()).min(1).default('*'), {
      title: 'Filter',
      dynamic: true,
      description: 'Child items whose name matches this wildcard (* and ?).',
    }),
    childType: presented(childTypeSchema.default('all'), {
      title: 'Child entries',
      dynamic: true,
      description: 'Which entries Child items lists. All includes links and other entries too.',
      options: optionTitles(childTypeSchema, {
        all: 'All',
        files: 'Files only',
        folders: 'Folders only',
      }),
    }),
    // C8e. Off by default: the lowered `file_list` (C8b) never recursed.
    recursive: presented(z.boolean().default(false), {
      title: 'Include subfolders',
      dynamic: true,
      description:
        "Also lists every subfolder's contents, each named by its path, e.g. 2026/a.csv.",
    }),
    modifiedStart: instant(
      'Modified from',
      'Only files last modified at or after this UTC time. Folders are left out when set.',
    ),
    modifiedEnd: instant(
      'Modified before',
      'Only files last modified before this UTC time. Folders are left out when set.',
    ),
    waitUntil: presented(waitUntilSchema.default('off'), {
      title: 'Wait until',
      dynamic: true,
      description:
        "Check the path, or the Source dataset's file or table, again on a timer until this holds, then read the ticked fields (ADF's Validation). A missing file, folder or table counts as not yet, and a table is not empty once it has a row. The run waits without holding a worker.",
      options: optionTitles(waitUntilSchema, {
        off: 'Off',
        exists: 'It exists',
        nonEmpty: 'It is not empty',
        minimumSize: 'It is at least N bytes',
      }),
    }),
    minimumSize: presented(z.number().int().min(1).optional(), {
      title: 'Minimum bytes',
      dynamic: true,
      description:
        'The file must be at least this many bytes. A folder at the path fails the node.',
    }),
    checkEverySeconds: presented(
      z.number().int().min(1).max(86_400).default(WAIT_UNTIL_CHECK_EVERY_DEFAULT),
      {
        title: 'Check every (seconds)',
        dynamic: true,
        description: "Seconds between checks. ADF's Sleep, default 10.",
      },
    ),
    giveUpAfterSeconds: presented(
      z.number().int().min(1).max(WAIT_UNTIL_GIVE_UP_MAX).default(WAIT_UNTIL_GIVE_UP_DEFAULT),
      {
        title: 'Give up after (seconds)',
        dynamic: true,
        description: `Fail the node if the condition still does not hold this long after the first check. ADF's Timeout, default 43200 (12 hours), at most 7 days and ${MAX_WAIT_UNTIL_CHECKS} checks.`,
      },
    ),
  })
  .superRefine((cfg, ctx) => {
    // As in `copyFilesConfigSchema`: refuse a setting that would be ignored,
    // rather than quietly ignore it.
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message });
    const seen = new Set<string>();
    for (const field of cfg.fieldList) {
      if (seen.has(field))
        issue('fieldList', `${GET_METADATA_FIELD_TITLES[field]} is ticked twice`);
      seen.add(field);
    }
    if (!seen.has('childItems')) {
      if (cfg.childFilter !== '*') issue('childFilter', 'only read when Child items is ticked');
      if (cfg.childType !== 'all') issue('childType', 'only read when Child items is ticked');
      if (cfg.recursive) issue('recursive', 'only read when Child items is ticked');
      if (cfg.modifiedStart !== undefined) {
        issue('modifiedStart', 'only read when Child items is ticked');
      }
      if (cfg.modifiedEnd !== undefined)
        issue('modifiedEnd', 'only read when Child items is ticked');
    }
    const separator = wildcardIssue(cfg.childFilter);
    if (separator !== undefined) issue('childFilter', separator);
    const window = modifiedWindowIssue(cfg.modifiedStart, cfg.modifiedEnd);
    if (window !== undefined) issue('modifiedEnd', window);
    // C8d
    if (cfg.waitUntil === 'minimumSize' && cfg.minimumSize === undefined) {
      issue('minimumSize', 'required when Wait until is It is at least N bytes');
    }
    if (cfg.waitUntil !== 'minimumSize' && cfg.minimumSize !== undefined) {
      issue('minimumSize', 'only read when Wait until is It is at least N bytes');
    }
    if (cfg.waitUntil === 'off') {
      if (cfg.checkEverySeconds !== WAIT_UNTIL_CHECK_EVERY_DEFAULT) {
        issue('checkEverySeconds', 'only read when Wait until is set');
      }
      if (cfg.giveUpAfterSeconds !== WAIT_UNTIL_GIVE_UP_DEFAULT) {
        issue('giveUpAfterSeconds', 'only read when Wait until is set');
      }
    } else if (cfg.giveUpAfterSeconds / cfg.checkEverySeconds > MAX_WAIT_UNTIL_CHECKS) {
      issue(
        'giveUpAfterSeconds',
        `at most ${MAX_WAIT_UNTIL_CHECKS} checks: raise Check every or lower Give up after`,
      );
    }
  });
export type GetMetadataConfig = z.infer<typeof getMetadataConfigSchema>;

/**
 * #1736 — the field outputs a Get metadata config leaves null: every field its
 * Field list does not tick. The output contract stays fixed (a contract derived
 * from the ticks would go stale when they change), so the validator warns on a
 * read of one of these instead. `undefined` when the field list is not a list,
 * which the config check already reports.
 */
export function untickedGetMetadataFields(
  config: unknown,
): ReadonlySet<GetMetadataField> | undefined {
  const list =
    typeof config === 'object' && config !== null
      ? (config as { fieldList?: unknown }).fieldList
      : undefined;
  if (!Array.isArray(list)) return undefined;
  return new Set(GET_METADATA_FIELDS.filter((f) => !list.includes(f)));
}

/**
 * #1600 OR41 C8c — what a Get metadata config asks that its connection's kind
 * cannot answer, or `undefined` when nothing. The adapters refuse it at
 * dispatch (`permanent`); the config schema cannot, because it does not see the
 * connection. One sentence per store, so the file system and the two databases
 * say the same thing about the same mistake.
 *
 * C8c-2 — on a file system the node reads a path or a delimited or Excel
 * dataset (`bindsDataset`, from the dispatch's resolved source), each with its
 * own fields. A database always reads its dataset, so it ignores the flag.
 *
 * C8d-2b — a table waits until it exists or holds a row; It is at least N
 * bytes is a file's, refused on a database.
 *
 * #1404 OR13 S3c — an s3 connection is a file store too: a path or a file
 * dataset, as on a file system. So is an azure_blob one (S4d).
 */
export function getMetadataKindIssue(
  config: GetMetadataConfig,
  connectionKind: GetMetadataConnectionKind,
  bindsDataset: boolean,
): string | undefined {
  if (connectionKind === 'fs' || connectionKind === 's3' || connectionKind === 'azure_blob') {
    if (bindsDataset) {
      if (config.path !== undefined) return BOTH_PATH_AND_DATASET;
      return fileDatasetFieldIssue(config.fieldList);
    }
    if (config.path === undefined) {
      return connectionKind === 'fs'
        ? 'File or folder path, or a delimited or Excel dataset chosen on Source, is required on a file system connection'
        : `File or folder path, or a delimited dataset chosen on Source, is required on ${connectionKind === 's3' ? 'an s3' : 'an azure_blob'} connection`;
    }
    return pathFieldIssue(config.fieldList);
  }
  const allowed: readonly GetMetadataField[] =
    GET_METADATA_FIELDS_BY_CONNECTION_KIND[connectionKind];
  const foreign = config.fieldList.filter((f) => !allowed.includes(f));
  if (config.path !== undefined) {
    return 'a table is chosen on the Source tab; clear File or folder path';
  }
  if (foreign.length > 0) return `${titles(foreign)} read a file system path, not a table`;
  const waits: readonly GetMetadataWaitUntil[] =
    GET_METADATA_WAIT_UNTIL_BY_CONNECTION_KIND[connectionKind];
  if (!waits.includes(config.waitUntil)) return WAIT_UNTIL_SIZE_NOT_ON_TABLE;
  return undefined;
}

/**
 * C8d-2b — the one Wait until choice a table cannot answer
 * ({@link GET_METADATA_WAIT_UNTIL_BY_CONNECTION_KIND}).
 */
const WAIT_UNTIL_SIZE_NOT_ON_TABLE =
  'It is at least N bytes needs a file; wait for a table with It exists or It is not empty';

const titles = (fields: readonly GetMetadataField[]): string =>
  fields.map((f) => GET_METADATA_FIELD_TITLES[f]).join(', ');

const BOTH_PATH_AND_DATASET =
  'a dataset chosen on Source names what to read; clear File or folder path';

/** C8c-2 — a ticked field a path cannot answer, named by what does answer it. */
function pathFieldIssue(fields: readonly GetMetadataField[]): string | undefined {
  const foreign = fields.filter((f) => !includes(GET_METADATA_FS_FIELDS, f));
  const tableOnly = foreign.filter((f) => !includes(GET_METADATA_FILE_DATASET_FIELDS, f));
  if (tableOnly.length > 0) {
    return `${titles(tableOnly)} read a database table, not a file system path`;
  }
  if (foreign.length > 0) {
    return `${titles(foreign)} read a delimited or Excel dataset chosen on Source, not a path`;
  }
  return undefined;
}

/** C8c-2 — a ticked field a delimited or Excel dataset cannot answer. */
function fileDatasetFieldIssue(fields: readonly GetMetadataField[]): string | undefined {
  const foreign = fields.filter((f) => !includes(GET_METADATA_FILE_DATASET_FIELDS, f));
  const folder = foreign.filter((f) => includes(GET_METADATA_FS_FIELDS, f));
  if (folder.length > 0) return `${titles(folder)} read a folder path, not a dataset`;
  if (foreign.length > 0) return `${titles(foreign)} read a database table, not a file`;
  return undefined;
}

const includes = (list: readonly GetMetadataField[], field: GetMetadataField): boolean =>
  list.includes(field);

/**
 * #1600 OR41 C8c — the save-time half of {@link getMetadataKindIssue}: what the
 * NODE, not the config, says about where Get metadata reads. A path addresses a
 * file system item and a source dataset (saved or inline) a table, so a node
 * with neither names nothing on any connection, and one with both names two
 * things. Both are refused at save, beside the config's own issues, so a new
 * node still shows its path as the next step. Which of the two the bound
 * connection's kind wants is checked at dispatch, where the kind is known.
 *
 * C8c-2 — so are the fields its path or dataset can never answer, whatever the
 * kind: a path is a file system item's, so its columns and rows come through a
 * dataset, and a dataset names one file or table, never a folder to list. A
 * saved dataset's kind is not known here, so the rest waits for dispatch.
 *
 * C8d-2b — so is It is at least N bytes on an inline dataset, which is a Table
 * or a Query, never a file.
 */
export function getMetadataNodeIssue(node: {
  readonly config: Readonly<Record<string, unknown>>;
  readonly datasetIds?: { readonly source?: string } | undefined;
  readonly inlineDatasets?: { readonly source?: unknown } | undefined;
}): string | undefined {
  const hasPath = node.config['path'] !== undefined;
  const hasTable = bindsSourceDataset(node);
  // Says both, because on a database the path is not drawn and the Source
  // tab's dataset is the step.
  if (!hasPath && !hasTable) {
    return 'config.path: required: a file or folder path, or a dataset chosen on Source';
  }
  if (hasPath && hasTable) return `config.path: ${BOTH_PATH_AND_DATASET}`;
  // C8d-2b — an inline dataset is a Table or a Query, never a file, so it has
  // no size to wait for. A saved dataset's kind is not known here: dispatch
  // refuses a table's.
  const wait = node.config['waitUntil'];
  if (
    node.inlineDatasets?.source !== undefined &&
    GET_METADATA_WAIT_UNTIL.some((w) => w === wait) &&
    !TABLE_WAIT_UNTIL.some((w) => w === wait)
  ) {
    return `config.waitUntil: ${WAIT_UNTIL_SIZE_NOT_ON_TABLE}`;
  }
  const list = node.config['fieldList'];
  // Not a list of fields: the config's own check reports it.
  if (!Array.isArray(list) || !list.every(isField)) return undefined;
  const issue = hasPath
    ? pathFieldIssue(list)
    : list.includes('childItems')
      ? `${titles(['childItems'])} read a folder path, not a dataset`
      : undefined;
  return issue === undefined ? undefined : `config.fieldList: ${issue}`;
}

const isField = (v: unknown): v is GetMetadataField =>
  typeof v === 'string' && (GET_METADATA_FIELDS as readonly string[]).includes(v);
