import { z } from 'zod';
import { optionTitles, presented, VALUE_TYPE_TITLES } from './field-presentation.js';

/**
 * #9 M2 (data-movement spec §2) — a DATASET: "a thing in a store, in a shape".
 *
 * A dataset is honestly both an ADDRESS and a CONTRACT, and the spec splits it
 * by role (§2, the role table): the **address** (which store, which table/path,
 * format options) lives on this MUTABLE row, while the **contract** (the column
 * mapping) lives in a `copy` node's config inside an IMMUTABLE `PipelineVersion`
 * — a run must execute the mapping it was authored with, but resolves the
 * address live.
 *
 * Mutable, and deliberately so: only pipelines are versioned; connections and
 * triggers are already mutable rows, and run binding is preserved by
 * `runs.pipelineVersionId` being NOT NULL / `onDelete: restrict`, not by every
 * resource being versioned. A dataset address is the same class of fact as a
 * `Connection`'s `config` — read live at dispatch — so a mutable dataset is
 * CONSISTENT with the binding model rather than an exception to it (§2).
 *
 * Modelled field-for-field on `connection.ts`, which the spec names as the
 * template; the deliberate omissions (no `active` pointer, no Publish, no
 * trigger binding, no audit event) are settled in §2.4.
 */

const dataTypeEnum = z.enum([
  'string',
  'integer',
  'number',
  'boolean',
  'date',
  'timestamp',
  'binary',
]);

/**
 * The CLOSED type set every column and every mapping target is drawn from
 * (§6.2). Closed on purpose: the coercion matrix defines an outcome for every
 * (source value → target type) pair, and every conversion either produces a
 * value or FAILS THE ROW — there is no "best effort" third outcome. A type
 * added here without a matrix row would be a silent corruption path.
 *
 * `binary` (#1131) is raw bytes — a sqlite `BLOB`, a postgres `bytea`. Its
 * matrix row is a PASSTHROUGH and nothing else: bytes in, the same bytes out;
 * every other source fails, a string included (base64? hex? UTF-8? nothing
 * declared which), and bytes into any other type already fail.
 */
export const DataTypeSchema = presented(dataTypeEnum, {
  title: 'Type',
  options: optionTitles(dataTypeEnum, VALUE_TYPE_TITLES),
});
export type DataType = z.infer<typeof DataTypeSchema>;

/**
 * One column of a dataset's DECLARED schema.
 *
 * `nullable` is REQUIRED with no default, and that is the point rather than an
 * oversight: it is a fact about the store, and either default would be a wrong
 * answer stated confidently. Defaulting it `false` would refuse a legitimate
 * `onError: 'null'` mapping (§6.2's per-column opt-out is refused where the sink
 * is not nullable); defaulting it `true` would bless a mapping that pushes a
 * constraint violation into the store mid-write, after part of the output is
 * already committed. An absent fact is neither — so it is refused at the read
 * boundary, exactly as `columns` itself is.
 */
export const DatasetColumnSchema = z.object({
  name: z.string().min(1),
  type: DataTypeSchema,
  nullable: z.boolean(),
});
export type DatasetColumn = z.infer<typeof DatasetColumnSchema>;

/**
 * The dataset KIND: which reader handles it, and therefore which shape its
 * `config` carries (§2.5 settles that format lives on the DATASET — not on the
 * linked service, which would multiply the credential-bearing object for a
 * presentational distinction, and not on the copy, which would leave a dataset
 * unable to describe its own columns).
 *
 * All four land with the resource because `kind` is part of the address
 * vocabulary portability must round-trip. The READERS that give each kind's
 * `config` keys meaning arrive later — M4 (`table`/`query`), M7 (`delimited`),
 * M11 (`excel`) — and each ticket brings its own config schema then (§2.6).
 *
 * #1405 OR14 — `json` (one array of records), `jsonl` (JSON Lines, one record
 * per line) and `parquet` join with their readers and writers.
 *
 * #1600 OR41 C2b — `inline`: rows kept in the node itself, a JSON array of
 * objects (catalogue §4.1's Inline source). It lives in no store, so it is an
 * INLINE kind only (`INLINE_DATASET_KINDS`): a saved dataset may not be one
 * (`SAVED_DATASET_KINDS`), and no store reader reads it — a rows Copy reads it
 * from its own config (`connectors/inline-rows.ts`).
 */
export const DatasetKindSchema = z.enum([
  'delimited',
  'excel',
  'table',
  'query',
  'json',
  'jsonl',
  'parquet',
  'inline',
]);
export type DatasetKind = z.infer<typeof DatasetKindSchema>;

/**
 * #1600 OR41 C1q (catalogue spec §4.1, Source "Database" row) — the kinds a node
 * may declare INLINE (`Node.inlineDatasets`), with no saved dataset behind it:
 * Use Table or Use Query, in the connection the node already binds.
 *
 * #1478 OR30 — and Delimited: a file in a folder, kept with the pipeline (the
 * Files row's format options). Its config is a saved delimited dataset's, checked
 * by the same strict schema, and it is read through the bound `fs` connection,
 * so the reader confines its `path` to that connection's `roots` exactly as it
 * does a saved one's. The path stays literal (`inlineLiteralIssue`).
 *
 * #1600 OR41 C2b — and Inline rows (`inline`): the rows themselves, a JSON
 * array of objects in `config.content`, which takes ⓕ. Copy's alone.
 */
export const INLINE_DATASET_KINDS = [
  'table',
  'query',
  'delimited',
  'inline',
] as const satisfies readonly DatasetKind[];
export const InlineDatasetKindSchema = z.enum(INLINE_DATASET_KINDS);
export type InlineDatasetKind = z.infer<typeof InlineDatasetKindSchema>;

/**
 * #1600 OR41 C1q — the `ResolvedDataset.id` an inline source dispatches under.
 * Never a stored row's id (those are generated), so the executor's same-dataset
 * self-copy check cannot match it; the PHYSICAL address check still refuses an
 * inline Table that is the sink's own table.
 */
export const INLINE_SOURCE_DATASET_ID = 'inline:source';

/**
 * #1600 OR41 C8c — whether a node binds a SOURCE dataset at all, saved or inline
 * (C1q): the stored form of what the executor resolves. One reading for the save
 * gate's Get metadata rule and the editor's optional-dataset picker.
 */
export function bindsSourceDataset(node: {
  readonly datasetIds?: { readonly source?: string } | undefined;
  readonly inlineDatasets?: { readonly source?: unknown } | undefined;
}): boolean {
  return node.datasetIds?.source !== undefined || node.inlineDatasets?.source !== undefined;
}

/**
 * #1396 — what a form or a list CALLS each kind, as `CONNECTION_KIND_LABELS`
 * does for connections. The enum value stays the identifier everywhere it is
 * stored or sent; this is display only, and a `Record` so a new kind cannot
 * ship without a name.
 */
export const DATASET_KIND_LABELS: Record<DatasetKind, string> = {
  delimited: 'Delimited text (CSV)',
  excel: 'Excel workbook',
  table: 'Database table',
  query: 'SQL query',
  json: 'JSON',
  jsonl: 'JSON lines',
  parquet: 'Parquet',
  inline: 'Inline rows',
};

/** #1413 OR22 — what each kind IS, as `CONNECTION_KIND_DESCRIPTIONS` says for connections. */
export const DATASET_KIND_DESCRIPTIONS: Record<DatasetKind, string> = {
  delimited: 'Rows of a CSV or other delimited text file on a file system connection.',
  excel: 'Rows of one sheet in an Excel workbook on a file system connection.',
  table: 'One table in a database, read in full, or written to by a copy.',
  query: 'The rows a SQL query returns from a database.',
  json: 'Records in a JSON file holding one array of objects, on a file system connection.',
  jsonl: 'Records in a JSON Lines file, one object per line, on a file system connection.',
  parquet: 'Rows of a Parquet file, with typed columns, on a file system connection.',
  inline: 'Rows written into the activity itself, as a JSON array of objects.',
};

export const DatasetSchema = z.object({
  id: z.string().min(1),
  /**
   * #3 G1 — stable cross-workspace identity, on the IDENTICAL contract as
   * `ConnectionSchema.resourceId` (§2.2): server-minted, never client-writable,
   * unique per owner.
   */
  resourceId: z.string().min(1),
  ownerId: z.string().min(1).nullable(),
  name: z.string().min(1),
  /**
   * The STORE this dataset lives in — a `Connection` id.
   *
   * This is a cross-resource REFERENCE, so it is a first-class field and never a
   * `config` key: `config` is an opaque `z.record` that nothing remaps, and a
   * local DB id hidden inside one would be committed to git verbatim and
   * resolve to nothing — or to something else — on import, with nothing thrown
   * (§3's finding, one layer up). The portability layer maps it to the
   * connection's `resourceId` on the way out and back on the way in.
   */
  connectionId: z.string().min(1),
  kind: DatasetKindSchema,
  /** Kind-specific, NON-SECRET options (§2.6). The store credential stays on the
   * connection; nothing in here is a secret sink. */
  config: z.record(z.string(), z.unknown()),
  /**
   * The DECLARED schema: an authoring aid (what auto-map matches against, §6.3)
   * and a read-side drift affordance (§7's schema (1)) — never a run input. The
   * dispatch-time gate gates the node's MAPPING against the store's ACTUAL
   * columns, deliberately not this list, so a stale declaration can neither
   * block a copy that would succeed nor bless one that would fail.
   *
   * REQUIRED with NO `.default([])` (§2.2, stated there in as many words). An
   * absent column list must fail loudly at the read boundary rather than be
   * manufactured as an empty schema — the #473 lesson, and the same fail-closed
   * shape `connection.ts` already applies to `secretStatus`. An empty declared
   * schema would otherwise read as "this table has no columns", and auto-map
   * would silently produce an empty mapping.
   */
  columns: z.array(DatasetColumnSchema),
  /**
   * #2 L13b — the per-dispatch override ALLOWLIST, reused VERBATIM from
   * `ConnectionSchema.parameters` (§2.2): the owner declares which `config` keys
   * a node may override per dispatch via `${}`, and the dispatch merge refuses
   * any resolved value that is `{$secret:…}`-marker-shaped. ADF datasets are
   * parameterised and studio already has exactly this mechanism, already
   * secret-refusing — so datasets adopt it rather than growing a second one.
   *
   * `.default([])` is fail-CLOSED here (an absent allowlist declares NOTHING
   * overridable), which is why it defaults where `columns` refuses: this default
   * withholds a permission, it does not manufacture a fact. As on Connection,
   * the WRITE body must NOT inherit it — Zod applies a `.default()` even through
   * `.partial()`, so a defaulted PATCH field would silently reset a stored
   * allowlist to `[]` (see `routes/datasets.ts`).
   */
  parameters: z.array(z.string().min(1)).default([]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Dataset = z.infer<typeof DatasetSchema>;

/** Insert shape: server sets `id`/`resourceId`/`createdAt`/`updatedAt`. */
export const NewDatasetSchema = DatasetSchema.omit({
  id: true,
  // Server-minted, like `id` — no write path (create OR patch) may supply it.
  resourceId: true,
  createdAt: true,
  updatedAt: true,
});
// `z.input` (not `z.infer`/`z.output`): every `New*` insert type in this package
// uses the PRE-parse type, so a field with `.default()` stays optional for
// callers instead of appearing spuriously required.
export type NewDataset = z.input<typeof NewDatasetSchema>;

/**
 * #1218 — what a `POST /api/datasets/sheets` call answers: the worksheet names
 * of an `excel` dataset's workbook, so the `sheet` field can be CHOSEN rather
 * than typed blind.
 *
 * The union — and the fact that a refusal travels as a 200 with `ok:false`
 * rather than a 4xx — is `ConnectionProbeResultSchema`'s, deliberately. Every
 * way this can fail is an ordinary authoring condition (the path is still being
 * typed, the file is not there yet, the workbook is not a workbook), not a
 * client protocol error, and the form renders all of them in ONE place.
 *
 * `sheets` elements are `z.string()` and NOT `.min(1)`. Excel cannot author an
 * empty worksheet name, so this only concerns a malformed container — and
 * `.min(1)` would make ONE such name fail the parse of the whole response,
 * turning "one odd sheet" into "this workbook cannot be inspected at all". The
 * empty name is reported truthfully and the FORM declines to offer it, which is
 * the narrow response to a narrow fault.
 */
export const DatasetSheetsResultSchema = z.union([
  z.object({ ok: z.literal(true), sheets: z.array(z.string()) }),
  z.object({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type DatasetSheetsResult = z.infer<typeof DatasetSheetsResultSchema>;
