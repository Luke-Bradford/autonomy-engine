import { z } from 'zod';
import { literalText, optionTitles, presented, singleLine } from '../schemas/field-presentation.js';
import { DataTypeSchema } from '../schemas/dataset.js';
import { interpolationMode } from '../engine/expr.js';
import { isSet } from './config-value.js';
import { SqlParameterValueSchema } from './dataset-config.js';
import { nocaseFold } from '../datamove/schema-drift.js';
import {
  COPY_MAX_PARALLEL_COPIES,
  copyLoadLiteralIssue,
  copyLoadSchema,
  parallelCopiesField,
} from './copy-files-config.js';
import {
  sessionLogConfigFields,
  sessionLogConnectionFolderField,
  sessionLogModeField,
  sessionLogIssues,
} from './session-log.js';

/** §6.2's per-column opt-out, named once so its display names can be checked against it. */
const copyOnErrorSchema = z.enum(['fail', 'null']);

/**
 * #996 M5 slice 1 (#1122) — the `copy` activity's MAPPING declaration
 * (data-movement spec §6.1).
 *
 * It lives here, beside `fs-activity-config.ts` and `dataset-config.ts`, because
 * that file states the rule for the whole catalog: an activity's config shape is
 * "the SINGLE SOURCE OF TRUTH … read by TWO independent sites" — the registry
 * and the server adapter. Slice 3's `copyConfigSchema` embeds this array, so
 * putting it anywhere else would strand it from its own consumer.
 *
 * §6.3 is the most important decision behind this shape, and it is the reason
 * the mapping is DECLARED rather than derived: auto-map is an AUTHORING action
 * that writes an explicit mapping into the node's config, and it never runs at
 * dispatch. Resolved at dispatch, renaming a source column would silently
 * re-map — the pipeline would keep succeeding while writing different data to
 * different columns, with nothing in the log to show it. #1077 settled the same
 * question the same way for run-log attribution; mapping is strictly more
 * dangerous, because the artefact is the user's data.
 */
/**
 * The fields both variants share, declared ONCE.
 *
 * There are two, and #1134 (M5 slice 4b) is where the second arrives: the
 * AUTHORED shape below and the DISPATCH shape an adapter re-parses. They differ
 * in exactly one field — `expression` — and in nothing else, which is why they
 * are built from this object rather than written twice. `fs-activity-config.ts`
 * states the rule this follows: an activity's config shape is read by "TWO
 * independent sites that previously each declared an inline `z.object` and could
 * silently drift (#578)". Two hand-mirrored copies here would be that defect
 * with an extra step, and 4c's catalog `configSchema` would make it three.
 */
const copyMappingEntryShape = {
  /** A source column name — XOR `expression`. */
  source: singleLine(z.string()).min(1).optional(),
  // `expression` — `source`'s XOR partner — is NOT declared here. It is the one
  // field whose TYPE differs between the two shapes, so `mappingArray` below
  // splices it in and documents it.
  /** The sink column this row writes. */
  sink: singleLine(z.string()).min(1),
  /**
   * The TARGET type, declared and never inferred. Drawn from the closed
   * `DataTypeSchema` set (`schemas/dataset.ts`) precisely because §6.2 defines
   * an outcome for every (source value → target type) pair: a type reachable
   * here without a matrix row would be a silent corruption path.
   */
  type: DataTypeSchema,
  /**
   * §6.2's per-column opt-out. `'fail'` (the default) fails the ROW on a
   * coercion failure; `'null'` writes a null instead.
   *
   * The refusal that pairs with it — `'null'` is REFUSED where the sink column
   * is `nullable: false`, because accepting it pushes the failure into the
   * store as a constraint violation, by which time part of the output is
   * already written — needs the RESOLVED sink dataset's columns and therefore
   * lands with the activity, which slice 3's re-split put in **slice 4**
   * (#1130) along with dataset resolution itself. It is named here so the
   * split is legible rather than lost between tickets.
   */
  onError: presented(copyOnErrorSchema.default('fail'), {
    title: 'On error',
    options: optionTitles(copyOnErrorSchema, { fail: 'Fail the row', null: 'Write null' }),
  }),
};

/**
 * One cross-row issue, with a path that is EITHER the whole array or one row's
 * field — never anything between.
 *
 * The tuple union is load-bearing rather than decorative. `params.ts` renders a
 * non-empty path as `mapping[${path[0]}].${path[1]}`, so a rule added later with
 * a length-1 path would silently emit `mapping[0].undefined` into an operator's
 * error string. Typed this way that rule does not compile, which is the only
 * form of "remember to keep these two files agreeing" that actually holds.
 */
export type CopyMappingShapeIssue = {
  path: readonly [] | readonly [number, 'source' | 'expression' | 'sink'];
  message: string;
};

/**
 * The mapping's WHOLE-ARRAY rules, as plain data so two independent gates can
 * share ONE declaration of them (#1176).
 *
 * There are three, and what they have in common is that none of them is a
 * property of a single field: a copy that maps nothing, two rows writing one
 * sink column, and the `source`/`expression` XOR. Zod expresses them as a
 * `superRefine` because they are cross-row; the #444 write gate
 * (`engine/params.ts`) needs the same three against a `Node.config['mapping']`
 * it holds as `unknown`. Returning issues as data is what lets both call it
 * rather than one of them re-deriving it — the drift `fs-activity-config.ts`
 * names (#578), which is how these rules came to be enforced on the canvas and
 * at dispatch but NOT at the gate that mints the version.
 *
 * `rows` is `readonly unknown[]`, not a typed row array, and that is
 * load-bearing rather than defensive: the write gate reaches this with whatever
 * an operator's git repo held, and `params.ts` pins non-object rows and
 * non-string fields as SILENT SKIPS. Typing the parameter would put a
 * `TypeError` on the gate's own path — a 500 where a 400 belongs. On the Zod
 * side the element parse runs BEFORE this, so it never sees a malformed row and
 * the widened type costs it nothing.
 *
 * The rejected alternative, recorded because it is the obvious one: have the
 * gate `CopyMappingSchema.safeParse(mapping)` instead. It refuses far more than
 * these three — the schema is `.strict()` with a required `type` and a
 * `sink.min(1)` — so it would turn every pinned per-field type skip into a
 * refusal, and make the gate a second, stricter authority on a shape the
 * adapter already owns. These three are the cross-row rules specifically
 * because those are the ones NOTHING else can see in time.
 *
 * The shape this follows is already in the tree, and naming it is the point:
 * `engine/params.ts`'s `jsonReplaySafetyErrors` is one pure function consumed
 * BOTH by a raw errors-array validator in that file and by
 * `schemas/replay-safety.ts`, which loops its messages into `ctx.addIssue` for
 * two Zod schemas. Same one-declaration/two-readers shape, opposite import
 * direction. It could not be reused directly — it returns flat strings where a
 * cross-row rule needs a per-row `path` — but it is the model, not
 * `fs-activity-config.ts`, which is only the cautionary tale of what happens
 * without one.
 */
export function copyMappingShapeIssues(rows: readonly unknown[]): CopyMappingShapeIssue[] {
  const issues: CopyMappingShapeIssue[] = [];
  // The CARDINALITY rule, on the array itself — `connection-config.ts`'s `roots`
  // ("an fs connection needs at least one allowed root") is the precedent. A
  // copy that maps no columns runs clean and moves nothing, which is the
  // silent-wrong direction every refusal in this file exists to avoid.
  if (rows.length === 0) {
    issues.push({ path: [], message: 'a copy maps no columns — add at least one mapping row' });
    return issues;
  }
  const seenSinks = new Set<string>();
  rows.forEach((raw, i) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
    const row = raw as { source?: unknown; expression?: unknown; sink?: unknown };
    // The XOR. Both issues carry a PER-ELEMENT `path` so a message names its own
    // row rather than the whole array. Two precedents, both in-tree: #1087's
    // `roots.superRefine` (`server/src/connectors/fs.ts`, `path: [index]`),
    // whose docstring makes the argument — "a whole-array check would have
    // reported only `roots`, which reads fine with one root and uselessly with
    // several" — and `refuseDuplicateNames` (`schemas/pipeline.ts`), which emits
    // `[i, 'name']` for the same reason.
    const hasSource = row.source !== undefined;
    const hasExpression = row.expression !== undefined;
    if (hasSource === hasExpression) {
      issues.push({
        path: [i, hasSource ? 'expression' : 'source'],
        message: hasSource
          ? "a mapping row takes either 'source' or 'expression', never both"
          : "a mapping row needs either 'source' or 'expression'",
      });
    }
    // Two rows writing one sink column is silent LAST-WINS into the operator's
    // store — the same class of defect the duplicate-name rule exists for, and
    // not one a store reports, because the second write is perfectly valid SQL.
    //
    // Compared as STRINGS, deliberately: a sink name that differs only in case
    // is caught downstream by `resolveSinkColumns`, which folds it onto the
    // store's own spelling and refuses the collision with the store's answer for
    // what "the same column" means (#1151). Folding here would be a second,
    // store-blind opinion about that.
    if (typeof row.sink !== 'string') return;
    if (seenSinks.has(row.sink)) {
      issues.push({
        path: [i, 'sink'],
        message: `duplicate sink column '${row.sink}' (each sink column may be written by one mapping row)`,
      });
    }
    seenSinks.add(row.sink);
  });
  return issues;
}

/**
 * Splices `expression` — the field that is the whole reason this file exists —
 * onto the shared shape, and applies the rules that hold whatever it is typed as.
 *
 * `expression` is a `${}` expression producing the value, XOR `source`. Its TYPE
 * is the parameter because the two call sites disagree about it, and the callers
 * below say why. The constraint that forces the disagreement: by the time a copy
 * reaches an adapter this field has been through the reducer, and a whole-value
 * `${}` reference PRESERVES ITS NATIVE TYPE (`engine/params.ts:740`) — so
 * `expression: '${params.limit}'` arrives as a NUMBER, and re-parsing
 * `preparedInput` through a string-typed schema would refuse a working pipeline
 * at dispatch. The pump types the substituted constant `unknown` for exactly this
 * reason (`datamove/pump.ts`), and it is a constant per DISPATCH rather than per
 * row, because §8 puts substitution in the reducer.
 */
const mappingArray = (expression: z.ZodType) =>
  z
    .array(z.object({ ...copyMappingEntryShape, expression }).strict())
    // All three whole-array rules — cardinality (#1172), the XOR, and the
    // duplicate sink — replayed from `copyMappingShapeIssues` rather than
    // declared here, because the #444 write gate enforces the same three
    // against an untyped `Node.config['mapping']` (#1176) and two hand-mirrored
    // copies of a cross-row rule are exactly the drift #578 names.
    //
    // The emitted issues are UNCHANGED by that move. The cardinality rule still
    // lands on `path: []` — an empty array has no row to name — which nested
    // under `copyInputSchema` emerges as `['mapping']`, so `formatZodIssues`
    // still prefixes it with the control an author can see. That prefix is the
    // point: `dataset-config.ts`'s object-level `superRefine` documents the
    // failure mode of losing it — an operator told two things clash but not
    // which control to touch. The only difference is the issue CODE
    // (`too_small` became `custom`), which nothing reads: the sole `issue.code`
    // consumer in the tree is `paramRules.ts`, scoped to params and outputs.
    //
    // SCOPE, stated so it is not overread: these three now hold on all three
    // paths — the canvas Apply pre-check, the #444 write gate (so git-import
    // and a direct POST too), and dispatch. What the gate still does NOT read is
    // per-FIELD types, which stay the schema's and the adapter's: `params.ts`
    // pins those as silent skips, and its docblock says why.
    .superRefine((rows, ctx) => {
      for (const issue of copyMappingShapeIssues(rows)) {
        // Spread: the tuple union is READONLY by design — that is what makes the
        // render in `params.ts` total — and Zod wants a mutable `PropertyKey[]`.
        ctx.addIssue({ code: 'custom', path: [...issue.path], message: issue.message });
      }
    });

/**
 * The AUTHORED mapping — what a node's config holds and what an author edits.
 * `expression` is the `${}` TEMPLATE, so it is a string here.
 */
export const CopyMappingSchema = mappingArray(z.string().optional());

/**
 * The DISPATCH mapping — what an adapter re-parses out of `preparedInput`.
 *
 * `expression` is `unknown` because by this point it is the SUBSTITUTED VALUE,
 * not the template: substitution happens in the reducer (§8), and a whole-value
 * reference PRESERVES ITS NATIVE TYPE (`engine/params.ts:740`). So
 * `expression: '${params.limit}'` reaches an adapter as a NUMBER and
 * `'${params.enabled}'` as a BOOLEAN. Re-parsing dispatch input through the
 * authored schema would refuse a working pipeline — the exact regression the
 * `expression` docblock above predicts, and the one this variant exists to stop.
 * The pump types the substituted constant `unknown` for the same reason.
 */
export const CopyDispatchMappingSchema = mappingArray(z.unknown().optional());

/**
 * How a `copy` writes into its sink — the catalogue's *Write behaviour* (§4.1,
 * #1600 OR41 C3a). Stored as `mode` because Append and Overwrite were stored
 * under that key before C3a, and renaming it would change every saved copy's
 * content hash for nothing.
 *
 * - `append` adds the rows.
 * - `overwrite` deletes the table's rows, then inserts, in one transaction.
 * - `truncate` empties the table with the store's TRUNCATE, then inserts. On
 *   SQLite, which has no TRUNCATE, it is the same `DELETE` as `overwrite`.
 * - `upsert` updates the rows whose Key columns match and inserts the rest.
 */
export const COPY_WRITE_MODES = ['append', 'overwrite', 'truncate', 'upsert'] as const;
export type CopyWriteMode = (typeof COPY_WRITE_MODES)[number];
const copyWriteModeSchema = z.enum(COPY_WRITE_MODES);

/**
 * #1600 OR41 C3b — Batch size (`writeBatchSize`). The default is the batch every
 * copy used before the field existed, so an empty field changes nothing (§8).
 * The ceiling bounds what one batch holds in memory: the reader buffers a whole
 * batch, and a sqlite sink writes it synchronously between event-loop yields.
 */
export const COPY_DEFAULT_BATCH_ROWS = 1000;
export const COPY_MAX_BATCH_ROWS = 10_000;

/** Where a key-column rule points: the whole field, or one entry of it. */
export type CopyKeyColumnIssue = {
  path: readonly [] | readonly [number];
  message: string;
};

/**
 * #1600 OR41 C3b — why a Pre-copy script breaks §8's literal rule, or `null`.
 * `inlineLiteralIssue`'s rule for the same reason: the script is SQL, so a `${`
 * substituted into it would let a value become a statement. The schema refines
 * on it (so dispatch refuses a raw `${` too, since `prepInput` passes the script
 * unsubstituted) and the #444 write gate replays it with the node's address.
 */
export function preCopyScriptIssue(config: Record<string, unknown>): string | null {
  const sql = config['preCopyScript'];
  return typeof sql === 'string' && sql.includes('${')
    ? "a Pre-copy script stays literal, so '${' in it is never evaluated — write :name in the SQL and give its value in Pre-copy bind values"
    : null;
}

/**
 * #1600 OR41 C6f-3 — ADF's `partitionOption`: Dynamic range (C6f-3), and
 * C6f-3b's Physical partitions of table.
 */
export const COPY_PARTITION_OPTIONS = ['none', 'dynamicRange', 'physicalPartitions'] as const;
export const copyPartitionOptionSchema = z.enum(COPY_PARTITION_OPTIONS);

/**
 * #1600 OR41 C6f-3 — the partition settings that would do something other than
 * what they say: a column or bound with nothing to partition, a degree with one
 * reader, Dynamic range with no column, or bounds the wrong way round. The
 * column stays literal (§8). A `${}` option or degree is decided at dispatch,
 * where the dispatch schema (the same shape) sees the resolved value.
 */
export function copyPartitionIssues(
  config: Record<string, unknown>,
): readonly { readonly field: string; readonly message: string }[] {
  const option = config['partitionOption'] ?? 'none';
  if (typeof option !== 'string' || interpolationMode(option).mode !== 'literal') return [];
  const issues: { field: string; message: string }[] = [];
  const column = config['partitionColumnName'];
  if (typeof column === 'string' && column.includes('${')) {
    issues.push({
      field: 'partitionColumnName',
      message:
        'the partition column stays literal, so a column name never comes from an expression',
    });
  }
  const names = config['partitionNames'];
  if (Array.isArray(names) && names.some((n) => typeof n === 'string' && n.includes('${'))) {
    issues.push({
      field: 'partitionNames',
      message: 'a partition name stays literal, so a table name never comes from an expression',
    });
  }
  if (names !== undefined && option !== 'physicalPartitions') {
    issues.push({
      field: 'partitionNames',
      message: 'partition names need Partition option Physical partitions',
    });
  }
  if (option !== 'dynamicRange') {
    if (column !== undefined) {
      issues.push({
        field: 'partitionColumnName',
        message: 'a partition column needs Partition option Dynamic range',
      });
    }
    for (const field of ['partitionLowerBound', 'partitionUpperBound']) {
      if (config[field] !== undefined) {
        issues.push({ field, message: 'a partition bound needs Partition option Dynamic range' });
      }
    }
  }
  if (option !== 'dynamicRange') {
    // Physical partitions read every partition at once, so a degree is Dynamic
    // range's alone.
    const degree = config['parallelCopies'];
    if (typeof degree === 'number' && degree > 1) {
      issues.push({
        field: 'parallelCopies',
        message: 'a rows Copy reads with one reader unless Partition option is Dynamic range',
      });
    }
    return issues;
  }
  // C6f-3b — an empty column is the table's primary key (ADF's default), so a
  // missing one is no longer refused here; a Query has no key, and its own
  // refusal lands when the read is planned.
  const lower = config['partitionLowerBound'];
  const upper = config['partitionUpperBound'];
  if (typeof lower === 'number' && typeof upper === 'number' && lower > upper) {
    issues.push({
      field: 'partitionLowerBound',
      message: 'the lower bound is above the upper bound',
    });
  }
  return issues;
}

/**
 * #1600 OR41 C6f-3b — what the canvas says, while authoring, about a Partition
 * option the bound source cannot honour. Only a PostgreSQL Table (either
 * option) or Query (Dynamic range, with its condition hook in the SQL) is read
 * in parts; anything else is refused when the copy runs, before the sink
 * writes. An ADVISORY, never a gate: it reads the dataset as the author sees it,
 * and null says nothing is known to be wrong (including an unbound source).
 */
export function partitionSourceAdvisory(
  option: unknown,
  source: {
    readonly connectionKind: string | undefined;
    readonly datasetKind: string | undefined;
    readonly datasetConfig: Readonly<Record<string, unknown>> | undefined;
  },
): string | null {
  if (option !== 'dynamicRange' && option !== 'physicalPartitions') return null;
  const { connectionKind, datasetKind, datasetConfig } = source;
  if (connectionKind === undefined || datasetKind === undefined) return null;
  const name = option === 'dynamicRange' ? 'Dynamic range' : 'Physical partitions of table';
  const refused =
    ' is read with one reader, so the copy fails when it runs. Set Partition option to None.';
  if (connectionKind !== 'postgres') {
    return `Partition option ${name} reads a PostgreSQL table${option === 'dynamicRange' ? ' or query' : ''}; this ${connectionKind === 'sqlite' ? 'SQLite' : 'source'}${refused}`;
  }
  if (datasetKind === 'table') return null;
  if (datasetKind !== 'query') {
    return `Partition option ${name} reads a PostgreSQL table${option === 'dynamicRange' ? ' or query' : ''}; a ${datasetKind} dataset${refused}`;
  }
  if (option === 'physicalPartitions') {
    return `Partition option ${name} reads a PostgreSQL table; a Query source${refused}`;
  }
  const sql = datasetConfig?.['sql'];
  if (typeof sql === 'string' && !/\?AdfDynamicRangePartitionCondition\b/.test(sql)) {
    return 'Partition option Dynamic range needs ?AdfDynamicRangePartitionCondition in the Query, where each range is applied (for example WHERE ?AdfDynamicRangePartitionCondition); without it the copy fails when it runs.';
  }
  return null;
}

/**
 * #1600 OR41 C5a — where an Incremental load's old watermark comes from:
 * Automatic is the value studio stored when this activity last committed a copy
 * of the same source, Expression is a value the pipeline supplies (a Lookup on a
 * control table, a parameter).
 */
export const COPY_WATERMARK_FROM = ['automatic', 'expression'] as const;
export const copyWatermarkFromSchema = z.enum(COPY_WATERMARK_FROM);

/**
 * #1600 OR41 C5a — the incremental settings that would do something other than
 * what they say. Load and Watermark from stay literal, because they decide
 * which other fields are required and whether studio stores a watermark, and
 * the column stays literal (§8). Incremental reads with one reader: a
 * partitioned incremental read is not built.
 */
export function copyIncrementalIssues(
  config: Record<string, unknown>,
): readonly { readonly field: string; readonly message: string }[] {
  const issues: { field: string; message: string }[] = [];
  const load = config['load'] ?? 'full';
  const from = config['watermarkFrom'] ?? 'automatic';
  const column = config['watermarkColumnName'];
  const old = config['watermarkOld'];
  const literal = copyLoadLiteralIssue(load);
  if (literal !== undefined) {
    issues.push(literal);
    return issues;
  }
  if (typeof from === 'string' && from.includes('${')) {
    issues.push({
      field: 'watermarkFrom',
      message: 'Watermark from stays literal, because it decides which fields apply',
    });
    return issues;
  }
  if (typeof column === 'string' && column.includes('${')) {
    issues.push({
      field: 'watermarkColumnName',
      message:
        'the watermark column stays literal, so a column name never comes from an expression',
    });
  }
  if (load !== 'incremental') {
    if (column !== undefined) {
      issues.push({
        field: 'watermarkColumnName',
        message: 'a watermark column needs Load Incremental',
      });
    }
    if (from === 'expression') {
      issues.push({
        field: 'watermarkFrom',
        message: 'Watermark from Expression needs Load Incremental',
      });
    }
    if (old !== undefined && from !== 'expression') {
      issues.push({ field: 'watermarkOld', message: 'an old watermark needs Load Incremental' });
    }
    return issues;
  }
  if (column === undefined) {
    issues.push({
      field: 'watermarkColumnName',
      message: 'Load Incremental needs a watermark column',
    });
  }
  if (from === 'expression') {
    if (old === undefined || (typeof old === 'string' && old.trim() === '')) {
      issues.push({
        field: 'watermarkOld',
        message: 'Watermark from Expression needs an old watermark',
      });
    }
  } else if (old !== undefined) {
    issues.push({
      field: 'watermarkOld',
      message:
        'an old watermark is read only with Watermark from Expression; Automatic stores its own',
    });
  }
  if ((config['partitionOption'] ?? 'none') !== 'none') {
    issues.push({
      field: 'load',
      message: 'Load Incremental reads with one reader, so set Partition option to None',
    });
  }
  return issues;
}

/**
 * #1600 OR41 C6d-1 — why Skip incompatible rows cannot apply, or `null`. ADF's
 * `enableSkipIncompatibleRow` "doesn't apply" with Upsert, and studio's
 * PostgreSQL Upsert writes each chunk as one set statement, so a rejected row
 * cannot be told apart from the rest. A `${}` Write behaviour is decided at
 * dispatch, where the dispatch schema (the same shape) sees the resolved value.
 * The schema refines on it and the #444 write gate replays it.
 */
export function copySkipIncompatibleIssue(config: Record<string, unknown>): string | null {
  if (config['skipIncompatibleRows'] !== true) return null;
  return literalWriteMode(config) === 'upsert' ? SKIP_INCOMPATIBLE_UPSERT_REFUSAL : null;
}

/** The one sentence save and both sinks refuse Skip incompatible rows with Upsert in. */
export const SKIP_INCOMPATIBLE_UPSERT_REFUSAL =
  'Skip incompatible rows does not apply to Upsert, as in ADF';

/**
 * #1600 OR41 C6e-1 — Verify after copy is refused with Upsert, as `null` when it
 * is fine. Not ADF's rule but studio's: an Upsert's store count is not the rows
 * it was sent on either store (SQLite adds 0 for a matched row when every
 * column is a key and N for a key that is not unique; PostgreSQL's `DISTINCT
 * ON` counts a key repeated in a chunk once), so a row-count check would fail
 * correct copies. A `${}` Write behaviour is left to dispatch, as C6d-1's is.
 */
export function copyVerifyConsistencyIssue(config: Record<string, unknown>): string | null {
  if (config['validateDataConsistency'] !== true) return null;
  return literalWriteMode(config) === 'upsert' ? VERIFY_CONSISTENCY_UPSERT_REFUSAL : null;
}

/** The one sentence save and both sinks refuse Verify after copy with Upsert in. */
export const VERIFY_CONSISTENCY_UPSERT_REFUSAL = 'Verify after copy does not apply to Upsert';

/**
 * A copy config's Write behaviour as stored, or `null` when it is a `${}` that
 * only dispatch can resolve. Absent is the default, Append. Untyped, because the
 * write gate holds an operator's raw config.
 */
function literalWriteMode(config: Record<string, unknown>): unknown {
  const mode = config['mode'] ?? 'append';
  return typeof mode === 'string' && interpolationMode(mode).mode !== 'literal' ? null : mode;
}

/**
 * The Key column rules (C3a), as plain data so the schema's `superRefine` and
 * the #444 write gate read ONE declaration — `copyMappingShapeIssues`' shape,
 * for its reason (#1176).
 *
 * - Key columns on any other write behaviour would be silently ignored. A
 *   `${}` behaviour is only known at dispatch, so it is not refused here.
 * - A key must be a mapped sink column, compared as a STRING as the duplicate
 *   sink rule is (#1151): the store folds case at dispatch, through
 *   `resolveSinkColumns`.
 * - A key named twice.
 * - A key whose mapping row writes NULL on a conversion error. A NULL key
 *   matches no row, so the sink refuses it at run time; this says so at save.
 *
 * `config` is untyped because the write gate holds an operator's raw config.
 * Anything that is not an array of strings is the schema's to refuse.
 */
export function copyKeyColumnIssues(config: Record<string, unknown>): CopyKeyColumnIssue[] {
  const keys = config['keyColumns'];
  if (!isSet(keys)) return [];
  // A `${}` Write behaviour is decided at dispatch, where it may be Upsert.
  const mode = literalWriteMode(config);
  if (mode === null) return [];
  if (mode !== 'upsert') {
    return [{ path: [], message: 'only read when Write behaviour is Upsert' }];
  }
  if (!Array.isArray(keys)) return [];
  const rows = Array.isArray(config['mapping']) ? (config['mapping'] as unknown[]) : null;
  const rowFor = (sink: string): Record<string, unknown> | undefined =>
    rows?.find(
      (r): r is Record<string, unknown> =>
        typeof r === 'object' && r !== null && (r as Record<string, unknown>)['sink'] === sink,
    );
  const issues: CopyKeyColumnIssue[] = [];
  const seen = new Set<string>();
  keys.forEach((key, i) => {
    if (typeof key !== 'string') return;
    if (seen.has(key)) {
      issues.push({ path: [i], message: `duplicate key column '${key}'` });
      return;
    }
    seen.add(key);
    // A whole-value `${}` mapping is only known at dispatch, where the sink
    // checks the key against the resolved columns.
    if (rows === null) return;
    const row = rowFor(key);
    if (row === undefined) {
      issues.push({
        path: [i],
        message: `'${key}' is not a mapped sink column, so no row carries its value`,
      });
    } else if (row['onError'] === 'null') {
      issues.push({
        path: [i],
        message: `the mapping row for '${key}' writes NULL on a conversion error, and a NULL key matches no row — set its On error to Fail`,
      });
    }
  });
  return issues;
}

/**
 * #1600 OR41 C3c — the catalogue's *Table option* (§4.1), ADF's `tableOption`.
 *
 * - `none` writes into a table that must already exist.
 * - `autoCreate` creates the table, when it does not exist, from the mapping's
 *   sink names and types, inside the copy's write transaction. An existing
 *   table is used as it is: nothing is altered.
 */
export const COPY_TABLE_OPTIONS = ['none', 'autoCreate'] as const;
export type CopyTableOption = (typeof COPY_TABLE_OPTIONS)[number];
const copyTableOptionSchema = z.enum(COPY_TABLE_OPTIONS);

/**
 * Auto-create's refusal of two sink names that differ only by case (C3c).
 *
 * The mapping compares sink names as strings (#1151), which is right for an
 * existing table: the sink resolves each name by the store's own case rule. A
 * table this copy CREATES has no such rule to defer to. SQLite refuses the pair
 * as a duplicate column, and PostgreSQL creates both and the sink then cannot
 * tell which one a name means. The authored and dispatch schemas both run it
 * (so a `${}` Table option is checked once resolved), and the sinks' DDL
 * builder again for a direct caller.
 */
export function autoCreateCollisionIssue(sinks: readonly string[]): string | null {
  const seen = new Map<string, string>();
  for (const sink of sinks) {
    const earlier = seen.get(nocaseFold(sink));
    if (earlier !== undefined) {
      return `Auto-create cannot create both '${earlier}' and '${sink}': the copy matches sink columns without case`;
    }
    seen.set(nocaseFold(sink), sink);
  }
  return null;
}

/**
 * Auto-create's save rule (C3c), over an UNTYPED config: the Zod refine below
 * and the #444 write gate (`params.ts`, which holds only `node.config`) both
 * run it, as they run `copyKeyColumnIssues`. One reader of the mapping's sink
 * names, so the two cannot disagree.
 */
export function copyTableOptionIssue(config: Record<string, unknown>): string | null {
  if (config['tableOption'] !== 'autoCreate') return null;
  const rows: unknown[] = Array.isArray(config['mapping']) ? config['mapping'] : [];
  const sinks = rows.flatMap((row) => {
    const sink =
      typeof row === 'object' && row !== null ? (row as { sink?: unknown }).sink : undefined;
    return typeof sink === 'string' ? [sink] : [];
  });
  return autoCreateCollisionIssue(sinks);
}

/**
 * The whole `copy` config, minus the one field the two variants disagree about
 * (#1134, §6.1+§4). Both variants below are built from this, for the reason the
 * `expression` docblock above gives about `mapping`: two independent `z.object`s
 * are how a shared config drifts (#578).
 *
 * Neither variant is `.strict()`, matching `fs-activity-config.ts`'s activity
 * schemas. Two independent reasons, one per variant: the dispatch path re-parses
 * a `preparedInput` the reducer built, and refusing an unrecognised key there
 * would turn an additive config field into a dispatch-time failure for pipelines
 * already saved; and the AUTHORED variant is handed a node's whole `config`
 * blob by the canvas — `config.outputs` included (#1 F13) — which a strict
 * schema would reject on every edit.
 *
 * `mode` defaults to the NON-DESTRUCTIVE arm. `'overwrite'` and `'truncate'`
 * empty the table inside the write transaction (§4), so a default that erased
 * the sink on an omitted field would be the worst possible polarity for a
 * mistyped config.
 *
 * §13's per-copy batch size is `writeBatchSize` (C3b), which the catalogue put
 * on the Sink tab. `preCopyScriptParameters` is the second field the two
 * variants type differently, for `mapping.expression`'s reason: an authored
 * value is text that may hold a `${}`, a dispatched one is what it resolved to.
 */
/** A Dynamic range bound: a whole number, or a date or time as text (C6f-3b). */
export const partitionBoundSchema = z.union([z.number().int(), z.string().min(1)]);

const copyInputShape = <T extends z.ZodType, B extends z.ZodType>(mapping: T, bindValue: B) =>
  z
    .object({
      mapping,
      // #1600 OR41 C3c — before Write behaviour, in ADF's order.
      tableOption: presented(copyTableOptionSchema.default('none'), {
        title: 'Table option',
        dynamic: true,
        description:
          "Auto-create from mapping creates the table from the mapping's sink columns and types " +
          'when it does not exist, before the Pre-copy script. Every column is nullable, with ' +
          'no primary key. An existing table is used as it is.',
        options: optionTitles(copyTableOptionSchema, {
          none: 'Use existing',
          autoCreate: 'Auto-create from mapping',
        }),
      }),
      mode: presented(copyWriteModeSchema.default('append'), {
        title: 'Write behaviour',
        dynamic: true,
        description:
          'Append adds the rows. Overwrite deletes the rows, then inserts, in one transaction. ' +
          'Truncate then insert empties the table with TRUNCATE (on PostgreSQL it needs the ' +
          'TRUNCATE privilege, fires no delete triggers, refuses a table a foreign key ' +
          'references and blocks readers until the copy commits; SQLite has no TRUNCATE, so ' +
          'there it deletes as Overwrite does). Upsert updates the rows whose Key columns ' +
          'match and inserts the rest. Defaults to Append.',
        options: optionTitles(copyWriteModeSchema, {
          append: 'Append',
          overwrite: 'Overwrite',
          truncate: 'Truncate then insert',
          upsert: 'Upsert',
        }),
      }),
      // Literal column names: §8 refuses a `${}` identifier at the write gate
      // (`validateCopyMappingIdentifiers`), as it does a mapping's sink.
      keyColumns: presented(z.array(z.string().min(1)).optional(), {
        title: 'Key columns',
        dynamic: {
          literalOnly: 'Column names stay literal, so an expression never names a column.',
        },
        description:
          'The sink columns that identify a row for Upsert, each a mapped sink column. Empty ' +
          "uses the table's primary key. A row whose key is NULL fails the copy, because a NULL " +
          'key matches no row. On MySQL the key must be exactly one unique index (the primary ' +
          'key counts), and the table may have no other unique index.',
      }),
      // #1600 OR41 C3b — ADF's `preCopyScript`. LITERAL, as an inline query's
      // SQL is (§8, `inlineLiteralIssue`): save refuses a `${` in it and the
      // reducer hands it to the sink unsubstituted (`prepInput`), so a value can
      // never become SQL. Its values bind through `preCopyScriptParameters`.
      preCopyScript: presented(literalText(z.string().min(1)).optional(), {
        title: 'Pre-copy script',
        dynamic: { literalOnly: 'SQL stays literal. Give its values in Pre-copy bind values.' },
        description:
          "One SQL statement, run once before the rows inside the copy's transaction, so a " +
          'failed copy undoes it, and before Write behaviour. Literal: write :name and give ' +
          'its value in Pre-copy bind values. Database sinks only.',
      }),
      preCopyScriptParameters: presented(z.record(z.string().min(1), bindValue).optional(), {
        title: 'Pre-copy bind values',
        dynamic: true,
      }),
      // #1600 OR41 C3b — ADF's `writeBatchSize`. The pump passes batches through
      // one for one, so this is the rows per read AND per write batch. Empty is
      // `COPY_DEFAULT_BATCH_ROWS`, today's batch, so a stored copy is unchanged.
      writeBatchSize: presented(z.number().int().min(1).max(COPY_MAX_BATCH_ROWS).optional(), {
        title: 'Batch size',
        dynamic: true,
        unit: 'rows',
        description: `Read and written per batch, 1 to ${COPY_MAX_BATCH_ROWS}. Empty is ${COPY_DEFAULT_BATCH_ROWS}.`,
      }),
      // #1600 OR41 C6a — the Settings tab's Session log, Delete's field. C6c-1b —
      // Write to the run log or a folder on the log connection, as Files as-is
      // (C6c-1a).
      logLevel: sessionLogConfigFields.logLevel,
      logTo: sessionLogConfigFields.logTo,
      logFolder: sessionLogConnectionFolderField,
      // C6c-2 — Reliable or Best effort, for a folder log.
      logMode: sessionLogModeField,
      // #1600 OR41 C6d-1 — ADF's `enableSkipIncompatibleRow`, Settings · Fault
      // tolerance. Literal like every boolean today (ⓕ on typed fields is OR38
      // #1573). Off writes exactly the statements a copy wrote before C6d.
      skipIncompatibleRows: presented(z.boolean().default(false), {
        title: 'Skip incompatible rows',
        dynamic: true,
        description:
          'Skips and logs a row the sink rejects (a duplicate key, NOT NULL, CHECK, a value the ' +
          "column cannot hold) instead of failing. A trigger's rejection still fails. Not with " +
          'Upsert. Slower when on.',
      }),
      // #1600 OR41 C5a — catalogue §4.1's Load toggle and its watermark, first
      // on the Source tab. ADF builds incremental copy from a Lookup, a Copy
      // and a Stored procedure
      // (https://learn.microsoft.com/azure/data-factory/tutorial-incremental-copy-overview);
      // studio folds the pattern into the Copy, and Expression keeps ADF's.
      load: presented(copyLoadSchema.default('full'), {
        title: 'Load',
        dynamic: true,
        description:
          'Incremental copies only the rows whose watermark column is above the old ' +
          'watermark, up to the highest value the source holds now. With Overwrite or ' +
          'Truncate then insert, the sink then holds only those rows.',
        options: optionTitles(copyLoadSchema, { full: 'Full', incremental: 'Incremental' }),
      }),
      // Literal, as the partition column is: §8 keeps an identifier out of expressions.
      watermarkColumnName: presented(literalText(singleLine(z.string().min(1))).optional(), {
        title: 'Watermark column',
        dynamic: {
          literalOnly: 'Column names stay literal, so an expression never names a column.',
        },
        description:
          'A column that only grows, such as a last-modified time or an increasing ID. Rows ' +
          'whose value is NULL, a row committed late with a value at or below the last ' +
          'watermark, and a row Skip incompatible rows skips are never copied.',
      }),
      watermarkFrom: presented(copyWatermarkFromSchema.default('automatic'), {
        title: 'Watermark from',
        dynamic: true,
        description:
          'Automatic stores the highest value each committed copy read, per activity and ' +
          'source, and the next run starts above it. Expression takes the old watermark from ' +
          'the pipeline, for example a Lookup on a control table.',
        options: optionTitles(copyWatermarkFromSchema, {
          automatic: 'Automatic',
          expression: 'Expression',
        }),
      }),
      watermarkOld: presented(bindValue.optional(), {
        title: 'Old watermark',
        dynamic: true,
        description:
          'The copy reads rows above this value. It is compared in the source store, in the ' +
          "column's type. A null value copies every row up to the highest value.",
      }),
      // #1600 OR41 C6f-3 — ADF's `partitionOption` on a database source
      // (https://learn.microsoft.com/azure/data-factory/connector-azure-database-for-postgresql#parallel-copy-from-azure-database-for-postgresql).
      // C6f-3b — Physical partitions of table, a Query source's partition hook,
      // date and time columns, and the primary key as the default column.
      partitionOption: presented(copyPartitionOptionSchema.default('none'), {
        title: 'Partition option',
        dynamic: true,
        description:
          'Dynamic range reads a PostgreSQL table or query in ranges of an integer, date or ' +
          'time column, at once. Physical partitions of table reads each partition of a ' +
          'partitioned table on its own session. The rows land in one transaction, in no fixed ' +
          'order.',
        options: optionTitles(copyPartitionOptionSchema, {
          none: 'None',
          dynamicRange: 'Dynamic range',
          physicalPartitions: 'Physical partitions of table',
        }),
      }),
      // Literal, as the partition column is: §8 keeps an identifier out of expressions.
      partitionNames: presented(z.array(z.string().min(1)).optional(), {
        title: 'Partition names',
        dynamic: {
          literalOnly: 'Table names stay literal, so an expression never names a table.',
        },
        description:
          'The partitions of the table to read, each one of its partitions. Empty reads every ' +
          'partition.',
      }),
      // Literal, as Key columns are: §8 keeps an identifier out of expressions.
      partitionColumnName: presented(literalText(singleLine(z.string().min(1))).optional(), {
        title: 'Partition column',
        dynamic: {
          literalOnly: 'Column names stay literal, so an expression never names a column.',
        },
        description:
          'A smallint, integer, bigint, date, time, timestamp or timestamptz column to split the ' +
          'reads on. Empty uses the primary key of a table. A unique column, such as the ' +
          'primary key, splits them evenly. A query names it in its partition condition.',
      }),
      partitionLowerBound: presented(partitionBoundSchema.optional(), {
        title: 'Partition lower bound',
        dynamic: true,
        description:
          "Sets the ranges' stride, not a filter: rows below it are still copied. Empty is the " +
          "column's lowest value.",
      }),
      partitionUpperBound: presented(partitionBoundSchema.optional(), {
        title: 'Partition upper bound',
        dynamic: true,
        description:
          "Sets the ranges' stride, not a filter: rows above it are still copied. Empty is the " +
          "column's highest value.",
      }),
      parallelCopies: parallelCopiesField(
        `How many partitions are read at once, 1 to ${COPY_MAX_PARALLEL_COPIES}, each on its ` +
          'own database session. Used with Partition option Dynamic range.',
      ),
      // #1600 OR41 C6e-1 — ADF's `validateDataConsistency` for a table copy
      // (https://learn.microsoft.com/azure/data-factory/copy-activity-data-consistency).
      // Literal, like Skip incompatible rows. Off commits exactly as before C6e.
      validateDataConsistency: presented(z.boolean().default(false), {
        title: 'Verify after copy',
        dynamic: true,
        description:
          'Before the copy commits, checks that the rows read equal the rows written plus the ' +
          'rows skipped. If they differ, the copy fails and is rolled back, so a trigger or rule ' +
          'that discards rows fails it. Not with Upsert.',
      }),
    })
    .superRefine((cfg, ctx) => {
      sessionLogIssues(cfg, (field, message) =>
        ctx.addIssue({ code: 'custom', path: [field], message }),
      );
      const tableIssue = copyTableOptionIssue(cfg);
      if (tableIssue !== null) {
        ctx.addIssue({ code: 'custom', path: ['tableOption'], message: tableIssue });
      }
      const scriptIssue = preCopyScriptIssue(cfg);
      if (scriptIssue !== null) {
        ctx.addIssue({ code: 'custom', path: ['preCopyScript'], message: scriptIssue });
      }
      if (cfg.preCopyScriptParameters !== undefined && cfg.preCopyScript === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['preCopyScriptParameters'],
          message: 'Pre-copy bind values need a Pre-copy script to bind into',
        });
      }
      const skipIssue = copySkipIncompatibleIssue(cfg);
      if (skipIssue !== null) {
        ctx.addIssue({ code: 'custom', path: ['skipIncompatibleRows'], message: skipIssue });
      }
      const verifyIssue = copyVerifyConsistencyIssue(cfg);
      if (verifyIssue !== null) {
        ctx.addIssue({ code: 'custom', path: ['validateDataConsistency'], message: verifyIssue });
      }
      for (const issue of copyIncrementalIssues(cfg)) {
        ctx.addIssue({ code: 'custom', path: [issue.field], message: issue.message });
      }
      for (const issue of copyPartitionIssues(cfg)) {
        ctx.addIssue({ code: 'custom', path: [issue.field], message: issue.message });
      }
      for (const issue of copyKeyColumnIssues(cfg)) {
        ctx.addIssue({
          code: 'custom',
          path: ['keyColumns', ...issue.path],
          message: issue.message,
        });
      }
    });

/**
 * The AUTHORED `copy` config — what a node's `config` holds, what the catalog
 * entry declares as its `configSchema` (M5 slice 4c, #1139), and what the
 * canvas validates an edit against before applying it.
 *
 * Differs from the dispatch variant in exactly ONE field, `mapping`, and shares
 * everything else through `copyInputShape` rather than by re-declaration. That
 * is not tidiness: `fs-activity-config.ts` states the rule this file's own
 * docblock cites — a config read by two independent sites that each declare
 * their own `z.object` is how they silently drift (#578) — and a hand-mirrored
 * `mode` here would have been the third copy.
 *
 * `mapping` is REQUIRED, with no `.default([])`. An empty default would author a
 * copy that runs clean and moves nothing, which is the silent-wrong direction
 * every refusal in this file exists to avoid; a missing mapping should be a
 * refusal an author can see. The cost this used to carry is PAID: until #1169
 * `deriveConfigFields` could not represent an array-of-objects, so the whole
 * copy form degraded to the JSON textarea and `mode` could not be set without
 * hand-typing a `mapping` beside it. M8 slice 1 built the general `objectList`
 * control §13 asked for, so a mapping is now authored as named row controls.
 */
export const copyInputSchema = copyInputShape(
  // #1396 — tags the exported instance: `copyInputShape` takes the mapping as
  // given, and only this authored variant is ever rendered by a form.
  presented(CopyMappingSchema, {
    title: 'Column mapping',
    dynamic: true,
  }),
  z.string(),
);

/**
 * The DISPATCH variant — what an adapter re-parses out of `preparedInput`
 * (#1134). See `CopyDispatchMappingSchema` for why `expression` is `unknown` by
 * the time it gets here.
 */
export const copyDispatchInputSchema = copyInputShape(
  CopyDispatchMappingSchema,
  SqlParameterValueSchema,
);

export type CopyMapping = z.infer<typeof CopyMappingSchema>;
export type CopyInput = z.infer<typeof copyInputSchema>;
export type CopyDispatchInput = z.infer<typeof copyDispatchInputSchema>;
