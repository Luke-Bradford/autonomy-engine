import { z } from 'zod';
import {
  DURATION_UNIT,
  optionTitles,
  presented,
  singleLine,
} from '../schemas/field-presentation.js';
import { isValidDateFormat } from '../datamove/coerce.js';
import { FORMAT_TOKEN_NAMES } from '../engine/functions.js';
import { formatZodIssues } from '../schemas/zod-issues.js';
import { MAX_TIMER_DELAY_MS } from './connection-config.js';
import { CONNECTION_KIND_LABELS, type ConnectionKind } from '../schemas/connection.js';
import {
  DATASET_KIND_LABELS,
  DatasetKindSchema,
  INLINE_DATASET_KINDS,
  type DatasetKind,
  type InlineDatasetKind,
} from '../schemas/dataset.js';
import { COPY_ACTIVITY_TYPE } from './types.js';

/**
 * #1119 M4 — the per-KIND shape of a `Dataset.config` (data-movement spec §2.6).
 *
 * `DatasetSchema.config` is a `z.record` at the schema level, exactly as
 * `ConnectionSchema.config` is, so §2.6 says the concrete shape "has to be
 * written down or it will be invented per ticket". This module is the dataset
 * half of that, deliberately mirroring `connection-config.ts` key for key: a
 * per-kind schema, an exhaustive `Record` keyed by the kind enum, a total
 * lookup function, and the kind list the authoring form's picker reads.
 *
 * WHERE IT IS ENFORCED, stated plainly because the honest answer is "not
 * everywhere yet": nothing validates a dataset's `config` on WRITE today —
 * `routes/datasets.ts` parses the row schema and stores `config` verbatim, the
 * same way `routes/connections.ts` runs no per-kind validation on a connection.
 * The gate that exists is at DISPATCH: the reader parses this schema before it
 * touches a store, and refuses a config that does not match. That is the
 * placement §8 argues for on the security-relevant half ("a file-backed dataset
 * must re-validate at dispatch and must not assume the stored connection is
 * well-formed"), but it does mean an operator learns about a malformed config
 * when a run fails rather than when they save. A save-time advisory on the
 * `connectionConfigAdvisory` precedent is worth having and is filed separately;
 * it would be an advisory, not a second gate.
 */

/**
 * A bare SQL identifier: a leading letter or underscore, then letters, digits,
 * underscores or `$`.
 *
 * Deliberately strict, and the strictness IS the security control (§8): a table
 * or schema name cannot be bound as a parameter, so the only two safe options
 * are "refuse anything that is not obviously an identifier" and "quote it". The
 * reader does BOTH — this shape check at the boundary, and `"`-quoting with
 * embedded-quote doubling at the point of interpolation. Names needing quoting
 * to be legal (spaces, leading digits, reserved words) are refused rather than
 * accommodated: §8's rule is that a dynamic identifier "is not 'risky if you are
 * careful'; it is unbindable, so it is prohibited", and the same reasoning
 * applies to an identifier that only a quoting rule makes safe.
 */
export const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Whether `value` is a bare SQL identifier (`SQL_IDENTIFIER_RE`) — the one
 * predicate both the schemas below and the reader's quoter consult. */
export function isSqlIdentifier(value: string): boolean {
  return SQL_IDENTIFIER_RE.test(value);
}

const sqlIdentifier = (label: string) =>
  singleLine(z.string()).refine(isSqlIdentifier, {
    message: `${label} must be a bare SQL identifier (letters, digits, _ or $; not starting with a digit)`,
  });

/**
 * A value a `query` dataset binds as a SQL PARAMETER.
 *
 * `boolean` is deliberately absent, and this was measured rather than assumed:
 * `better-sqlite3@12.11.1` throws `TypeError: SQLite3 can only bind numbers,
 * strings, bigints, buffers, and null` on a boolean. Declaring one here would
 * move a runtime throw mid-scan to a config-parse refusal, but it would still
 * be a value nobody can use — so the type says what the driver accepts. An
 * author who means a SQLite boolean writes `0` or `1`, which is what the column
 * holds anyway.
 */
export const SqlParameterValueSchema = z.union([z.string(), z.number(), z.null()]);
export type SqlParameterValue = z.infer<typeof SqlParameterValueSchema>;

/**
 * #1600 OR41 C1q-c — the query timeout a NEW query source starts with: ADF's
 * copy-source `queryTimeout` default, 02:00:00. Written into the new source, not
 * applied at dispatch: a query saved without one keeps running with none, so an
 * upgrade never puts a limit on a pipeline that already runs (catalogue §8, the
 * C0f activity-timeout decision's reasoning).
 */
export const NEW_QUERY_TIMEOUT_SECONDS = 2 * 60 * 60;

/** `table` — a whole table in the store, addressed by identifier (§2.6). */
export const tableDatasetConfigSchema = z.object({
  /** Optional namespace. SQLite has no schemas in the Postgres sense but does
   * have ATTACHed database aliases, and `postgres` (M10) needs it for real. */
  schema: presented(sqlIdentifier('schema').optional(), {
    title: 'Schema',
  }),
  table: presented(sqlIdentifier('table'), {
    title: 'Table',
    description: 'A bare identifier: letters, digits, _ or $.',
  }),
});

/**
 * The longest Query timeout (#1799): PostgreSQL's `statement_timeout`, which the
 * last stretch of a read lowers to the time left, takes an integer of ms, and
 * refuses anything past 2^31-1 ("Value exceeds integer range", measured on 17).
 */
export const MAX_QUERY_TIMEOUT_SECONDS = Math.floor(MAX_TIMER_DELAY_MS / 1000);

/**
 * `query` — a literal SQL statement, with named parameters bound (§2.6, §8).
 *
 * `sql` is LITERAL: `${}` in a copy node reaches the parameter VALUES, never the
 * statement text, so injection is impossible by construction rather than by
 * escaping. The reader enforces the other half — it only ever `prepare(...)`s
 * this string and steps it as a cursor, never `run`s or `exec`s it, so a
 * statement that returns no rows (an `ATTACH`, an `UPDATE`, a `PRAGMA`) is
 * refused instead of executed.
 */
export const queryDatasetConfigSchema = z.object({
  sql: presented(z.string().min(1), {
    title: 'SQL statement',
    description: 'One statement that returns rows. Write :param for each bind value.',
  }),
  /**
   * Named bind values, keyed WITHOUT the `:` prefix the SQL carries.
   *
   * `:name` is the PORTABLE spelling and each store's reader binds it in its
   * own (#1194): sqlite binds by name, postgres has no named parameters at all
   * and binds positionally, so its reader rewrites `:name` to `$n` at dispatch
   * — see `datamove/sql-placeholders.ts` for why finding a `:name` needs a lexer.
   * MEASURED: better-sqlite3 also honours `@name` and `$name` from this same
   * record, and both are sqlite-ONLY — `$name` opens a dollar-quoted string on
   * postgres. Write `:name` if the dataset should survive being re-pointed at
   * another store, which is the whole point of the dataset layer.
   */
  parameters: presented(z.record(z.string().min(1), SqlParameterValueSchema).optional(), {
    title: 'Bind values',
    description: 'A value for each :param in the statement, keyed without the colon.',
  }),
  /**
   * #1600 OR41 C1q-c — ADF's copy-source `queryTimeout`, in whole seconds, the
   * unit of the activity timeout beside it. Absent = no limit (see
   * `NEW_QUERY_TIMEOUT_SECONDS` for why absent is not the default).
   *
   * WALL CLOCK from the statement's start to its last row, so it includes the
   * time a copy spends writing between batches: the cursor is open for all of
   * it. Both readers check it before pulling a batch after the first, so no pull
   * starts past it. A read whose rows run out exactly at a batch boundary needs
   * one more, empty pull, which is refused like any other. What bounds the pull
   * in flight differs by store, and the claim is exactly this: postgres lowers
   * `statement_timeout` to the time left in the final stretch, so a FETCH is
   * cancelled at the limit; sqlite steps synchronously and cannot be
   * interrupted, so a batch already being pulled finishes, its last batch
   * included, and a one-batch read (an aggregate) is never cut short.
   */
  queryTimeoutSeconds: presented(
    z.number().int().positive().max(MAX_QUERY_TIMEOUT_SECONDS).optional(),
    {
      // Not "Query timeout": with the DURATION_UNIT, that name would hold the
      // activity Timeout's ("Timeout (duration)"), which Copy's panel also draws (#1396).
      title: 'Query time limit',
      unit: DURATION_UNIT,
      description:
        "The whole read's limit, checked between batches, as D.HH:MM:SS (1.00:00:00 is a day) or whole seconds. Blank means no limit.",
    },
  ),
});

/**
 * The text encodings a `delimited` file may declare (#1163, M7 slice 1).
 *
 * A CLOSED set, and each member is named for what Node's `TextDecoder` ACTUALLY
 * decodes rather than for what an operator might hope. Measured on node v25.9.0:
 * `new TextDecoder('latin1').encoding` is `windows-1252`, and so is `ascii`'s —
 * both labels are aliases for cp1252, which maps every byte and therefore never
 * refuses one. Offering `latin1` would promise ISO-8859-1's C1 controls and
 * silently deliver `€` for `0x80`; offering `ascii` would promise a 7-bit
 * refusal that never comes. So the member is `windows-1252`, which is true.
 *
 * Closed because an unrecognised label reaching `new TextDecoder(label)` throws
 * a raw `RangeError` that nothing in the connector error model maps — a refusal
 * at the config boundary is the same fact, said where it can be understood.
 */
export const DELIMITED_ENCODINGS = ['utf-8', 'utf-16le', 'utf-16be', 'windows-1252'] as const;
export const DelimitedEncodingSchema = z.enum(DELIMITED_ENCODINGS);
export type DelimitedEncoding = z.infer<typeof DelimitedEncodingSchema>;

/**
 * #1405 OR14 — how a file dataset's bytes are packed on disk. `none` reads and
 * writes the bytes as they are; `gzip` inflates them on read and deflates them
 * on write. Declared rather than sniffed: a reader that guessed from the first
 * bytes would read a plain file that happens to start `1f 8b` as garbage.
 */
export const FILE_COMPRESSIONS = ['none', 'gzip'] as const;
export const FileCompressionSchema = z.enum(FILE_COMPRESSIONS);
export type FileCompression = z.infer<typeof FileCompressionSchema>;

/** The Compression field, shared by every file kind that can be gzipped. */
const compressionField = () =>
  presented(FileCompressionSchema.default('none'), {
    title: 'Compression',
    description: 'Gzip reads and writes the file gzipped. Defaults to none.',
    options: optionTitles(FileCompressionSchema, { none: 'None', gzip: 'Gzip' }),
  });

/** The three roles a single character can play in a delimited file. Sharing one
 * character between any two of them makes the grammar ambiguous with itself. */
const DELIMITED_ROLES = ['delimiter', 'quote', 'escape'] as const;

/**
 * A single character that is not a row terminator.
 *
 * ONE character, deliberately: a multi-character delimiter is a different
 * parser, and admitting it here would leave a config that saves cleanly and then
 * splits nothing. A terminator (`\n`, `\r`) in any of the three roles would make
 * the end of a field indistinguishable from the end of a row.
 */
const delimitedChar = (role: string) =>
  singleLine(z.string())
    .length(1, { message: `${role} must be exactly one character` })
    .refine((c) => c !== '\n' && c !== '\r', {
      message: `${role} cannot be a line terminator`,
    });

/**
 * `delimited` — a separated-values FILE in an `fs` store (§2.6). #1163, M7 slice 1.
 *
 * §2.6's eight keys, in full. (Four places in the tree list seven and omit
 * `escape`; #1163 corrects them.)
 *
 * **WHAT IS DEFAULTED, AND WHY `header` IS NOT.** §2.6 authorises a default for
 * `delimiter` alone. `quote` and `encoding` are defaulted here as well, because a
 * separated-values file that declares neither is overwhelmingly RFC 4180 UTF-8
 * and because guessing either WRONG produces visibly mangled text — a failure an
 * operator sees immediately rather than a plausible wrong value they never do.
 *
 * `header` fails that test in both directions and therefore carries NO default:
 * defaulted true it EATS ROW 1 of a headerless file and names every column after
 * a data value; defaulted false it turns the header into a data row. Either way
 * the copy succeeds and the data is wrong, which is the one outcome this spec
 * exists to prevent. §2.6's own M4 correction is the precedent, and it goes
 * further — `configForm.ts`'s `ABSENTABLE_WRAPPERS` treats a `.default()`ed field
 * as optional, and an unchecked optional box OMITS its key, so a defaulted
 * `header` could not be set to `false` distinguishably from "not set" at all.
 * That is exactly how `readonly` became `writable`.
 *
 * `header: false` stays expressible, because it is a real property of real
 * files. Naming its columns is the READER's problem and is settled in the
 * parser's docblock, not here.
 *
 * `nullValue` has NO `.min(1)` and that is load-bearing: `coerceValue` tests
 * `opts.nullValue !== undefined`, so `''` is a meaningful declaration ("an empty
 * field means NULL") for a file that uses one. A minimum length would read as
 * tidying and would silently delete that capability.
 *
 * `dateFormat` is validated against the coercion matrix's OWN compiler
 * (`isValidDateFormat`), so a format every row would reject is refused at save
 * rather than discovered once per row at run time.
 */
export const delimitedDatasetConfigSchema = z
  .object({
    /** Confined against the `fs` connection's `roots` at DISPATCH, never here
     * (§8) — this schema is shared with the browser and knows no filesystem. */
    path: presented(singleLine(z.string()).min(1), {
      title: 'File path',
      description:
        'An absolute path inside one of the connection’s allowed folders, or one relative to the first (on S3, relative to the prefix). A file name with * or ? (in/2026/*.csv) reads every matching file in that folder, in name order.',
    }),
    delimiter: presented(delimitedChar('delimiter').default(','), {
      title: 'Delimiter',
      description: 'Defaults to a comma.',
    }),
    quote: presented(delimitedChar('quote').default('"'), {
      title: 'Quote character',
      description: 'Defaults to ".',
    }),
    /** Absent means RFC 4180: a doubled quote is the only escape. Declaring one
     * ADDS "the next character is literal" inside a quoted field. */
    escape: presented(delimitedChar('escape').optional(), {
      title: 'Escape character',
      description: 'Makes the next character literal inside quotes. Blank: only a doubled quote.',
    }),
    header: presented(z.boolean(), {
      title: 'First row is a header',
    }),
    encoding: presented(DelimitedEncodingSchema.default('utf-8'), {
      title: 'Encoding',
      description: 'Defaults to UTF-8.',
      options: optionTitles(DelimitedEncodingSchema, {
        'utf-8': 'UTF-8',
        'utf-16le': 'UTF-16 LE',
        'utf-16be': 'UTF-16 BE',
        'windows-1252': 'Windows-1252',
      }),
    }),
    compression: compressionField(),
    /** §6.4 — the NULL sentinel. Default: none, so an empty field is the empty
     * STRING. CSV cannot distinguish `""` from absent and studio will not guess.
     * #1405 — a copy WRITING the file writes a null as this text, and as an
     * empty field when there is none. */
    nullValue: presented(singleLine(z.string()).optional(), {
      title: 'Null marker',
      description: 'Text that means NULL. Blank: an empty field is an empty string.',
    }),
    /** §6.2 — the ONLY way a textual date is read. Absent plus a `date`/
     * `timestamp` target is a refusal (`no_date_format`), never a guess. */
    dateFormat: presented(
      singleLine(z.string())
        .refine(isValidDateFormat, {
          message:
            `dateFormat must use the closed token set (${FORMAT_TOKEN_NAMES.join(', ')}), ` +
            'each at most once',
        })
        .optional(),
      {
        title: 'Date format',
        description:
          'How dates are written, e.g. yyyy-MM-dd. Needed to read a date or timestamp column.',
      },
    ),
  })
  .superRefine((config, ctx) => {
    // Reported on the SECOND role of each colliding pair, so the message names a
    // field. An object-level issue carries `path: []`, and `formatZodIssues`
    // then prints it with no prefix at all — the operator would be told two
    // things clash without being told which control to touch.
    for (let i = 0; i < DELIMITED_ROLES.length; i += 1) {
      for (let j = i + 1; j < DELIMITED_ROLES.length; j += 1) {
        const a = DELIMITED_ROLES[i] as (typeof DELIMITED_ROLES)[number];
        const b = DELIMITED_ROLES[j] as (typeof DELIMITED_ROLES)[number];
        if (config[a] === undefined || config[a] !== config[b]) continue;
        ctx.addIssue({
          code: 'custom',
          path: [b],
          message: `${b} cannot be the same character as ${a} ('${String(config[a])}')`,
        });
      }
    }
  });

/**
 * `excel` — one WORKSHEET of an `.xlsx` workbook in an `fs` store (§2.6).
 * #1215, M11 slice 2.
 *
 * §2.6's row is `path`, `sheet` (name or index), `headerRow`, `nullValue`,
 * `dateFormat`. THREE CORRECTIONS, recorded on the M4/M7 precedent because each
 * one is a shape that would have saved cleanly and then copied wrong data.
 *
 * **1. `sheet` and `sheetIndex` are SEPARATE keys, exactly one required.** A
 * worksheet can legitimately be NAMED `"3"`, so a single name-or-index value
 * makes that sheet unaddressable — and, worse, reads a DIFFERENT sheet while
 * SUCCEEDING. It also avoids §13's named trap: `configForm.ts`'s `classify`
 * renders any construct it cannot classify as a JSON textarea, and a `z.union`
 * is one, so the single-key spelling would have handed the operator a JSON box
 * where two plain controls belong.
 *
 * **NEITHER IS DEFAULTED**, and that is the same rule `header` is here for. Two
 * sheets of one workbook routinely carry the same column names (`Jan`, `Feb`),
 * so defaulting to the first sheet copies the wrong month and reports success —
 * invisible, where a mangled value is not. `xlsx-read.ts`'s `resolveSheet` does
 * carry a first-sheet fallback for a caller that supplies neither; this schema
 * is what makes that branch unreachable from a dataset, which is the layer the
 * decision belongs at.
 *
 * **2. `header` is REQUIRED**, applying M7's correction unchanged: defaulted
 * true it eats row 1 of a headerless sheet, defaulted false it turns the header
 * into a data row, and both succeed with wrong data. `ABSENTABLE_WRAPPERS`
 * makes it worse for a boolean specifically — a `.default()`ed field reads as
 * optional and an unchecked optional box OMITS its key, so a defaulted `header`
 * could not be set to `false` distinguishably from "not set" at all.
 *
 * **3. `headerRow` means WHICH ROW HOLDS THE HEADER** (default 1), which is
 * meaningful only when `header` is true. A spreadsheet routinely carries title
 * or note rows above its header; a CSV does not, which is why `delimited` has
 * no such key. Setting it past 1 while `header` is false is REFUSED rather than
 * silently ignored — the operator has said two contradictory things, and
 * honouring one quietly is how a copy reads the wrong row.
 *
 * `dateFormat` is NARROWER here than in `delimited`, and the difference is the
 * point of the kind: an Excel date cell is genuinely TYPED, so it needs no
 * declared format and gets none. §6.2's "parsed by the declared format ONLY,
 * never guessed" governs TEXT cells, which is where this still applies.
 *
 * `nullValue` is narrower for the same reason and it is worth being exact,
 * because the obvious statement ("Excel distinguishes a blank cell from an
 * empty string natively") argues for the opposite conclusion. `coerceValue`
 * applies the sentinel only to a `string` value, and a blank cell already
 * arrives as `null` — so on an excel dataset this key does exactly one thing:
 * turn a TEXT cell whose content is literally the sentinel (`\N`, `NULL`) into
 * a null. That is a real shape in exported spreadsheets, which is why the key
 * stays; it is simply not doing the work it does for a CSV.
 */
export const excelDatasetConfigSchema = z
  .object({
    /** Confined against the `fs` connection's `roots` at DISPATCH, never here
     * (§8) — this schema is shared with the browser and knows no filesystem. */
    path: presented(singleLine(z.string()).min(1), {
      title: 'Workbook path',
      description:
        'An absolute path inside one of the connection’s allowed folders, or one relative to the first.',
    }),
    /** The worksheet BY NAME. Mutually exclusive with `sheetIndex`. */
    sheet: presented(singleLine(z.string()).min(1).optional(), {
      title: 'Sheet',
      description:
        'The worksheet, as named in the workbook. Give exactly one of Sheet and Sheet number.',
    }),
    /** The worksheet by 1-BASED position, for a workbook whose sheet names are
     * unstable or unprintable. Mutually exclusive with `sheet`. */
    sheetIndex: presented(z.int().min(1).optional(), {
      title: 'Sheet number',
      description:
        'The worksheet by position, counting from 1. Give exactly one of Sheet and Sheet number.',
    }),
    header: presented(z.boolean(), {
      title: 'Has a header row',
    }),
    /** 1-based; only meaningful with `header: true`. */
    headerRow: presented(z.int().min(1).default(1), {
      title: 'Header row',
      description:
        'Which row holds the headings, counting from 1. Defaults to 1; above 1 needs Has a header row.',
    }),
    /** §6.4 — the NULL sentinel, for TEXT cells that spell null out. */
    nullValue: presented(singleLine(z.string()).optional(), {
      title: 'Null marker',
    }),
    /** §6.2 — the ONLY way a TEXTUAL date is read. A date-typed CELL needs none. */
    dateFormat: presented(
      singleLine(z.string())
        .refine(isValidDateFormat, {
          message:
            `dateFormat must use the closed token set (${FORMAT_TOKEN_NAMES.join(', ')}), ` +
            'each at most once',
        })
        .optional(),
      {
        title: 'Date format',
        description:
          'How a date written as text is read, e.g. yyyy-MM-dd. A date-typed cell needs none.',
      },
    ),
  })
  .superRefine((config, ctx) => {
    // Reported on a FIELD path, never at the object root: `formatZodIssues`
    // prints a root-level issue with no prefix at all, so the operator would be
    // told two things clash without being told which control to touch. This is
    // `delimitedDatasetConfigSchema`'s own lesson, applied rather than restated.
    const named = config.sheet !== undefined;
    const indexed = config.sheetIndex !== undefined;
    if (named && indexed) {
      ctx.addIssue({
        code: 'custom',
        path: ['sheetIndex'],
        message: 'sheetIndex cannot be set alongside sheet — name the worksheet exactly one way',
      });
    } else if (!named && !indexed) {
      ctx.addIssue({
        code: 'custom',
        path: ['sheet'],
        message:
          'one of sheet (by name) or sheetIndex (1-based) is required — the worksheet is never guessed',
      });
    }
    if (config.header === false && config.headerRow > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['headerRow'],
        message: 'headerRow only means something with header: true; it is not silently ignored',
      });
    }
  });

/**
 * #1405 OR14 — `json` and `jsonl`: records in a JSON file on an `fs` store.
 * `json` holds ONE top-level array whose elements are the records; `jsonl` holds
 * one record per line. The same keys for both, from one builder.
 *
 * Each record is an OBJECT, and its keys are the columns, taken from the FIRST
 * record (a later record naming another key is refused, never dropped). A
 * nested object or array is carried as its JSON text.
 *
 * No `encoding`: JSON is UTF-8 (RFC 8259 §8.1). No `nullValue`: JSON has a real
 * null. No `header`: the keys name the columns. `dateFormat` stays, for a date
 * written as a string, which is the only way JSON can write one.
 */
const jsonFileDatasetConfigSchema = (described: string) =>
  z.object({
    /** Confined against the `fs` connection's `roots` at DISPATCH (§8). */
    path: presented(singleLine(z.string()).min(1), {
      title: 'File path',
      description: `${described} An absolute path inside one of the connection’s allowed folders, or one relative to the first.`,
    }),
    compression: compressionField(),
    dateFormat: presented(
      singleLine(z.string())
        .refine(isValidDateFormat, {
          message:
            `dateFormat must use the closed token set (${FORMAT_TOKEN_NAMES.join(', ')}), ` +
            'each at most once',
        })
        .optional(),
      {
        title: 'Date format',
        description:
          'How a date written as a string is read, e.g. yyyy-MM-dd. Needed to read a date or timestamp column.',
      },
    ),
  });

export const jsonDatasetConfigSchema = jsonFileDatasetConfigSchema(
  'A file holding one JSON array of objects.',
);
export const jsonlDatasetConfigSchema = jsonFileDatasetConfigSchema(
  'A file holding one JSON object per line.',
);

/**
 * #1600 OR41 C2b — `inline`: Inline rows, catalogue §4.1's Inline source in a
 * rows Copy. `content` is a JSON array of objects, one per row, and takes ⓕ,
 * so an earlier activity's rows (`${nodes.lookup.output.rows}`) can be copied
 * into any sink. Stored as text; a whole-value `${}` resolves to the array
 * itself, so the run reads either (`inlineRowsOf`).
 */
export const inlineRowsDatasetConfigSchema = z.object({
  content: presented(z.string(), {
    title: 'Rows',
    description:
      'A JSON array of objects, one object per row, such as [{"id": 1, "name": "Ada"}]. Each key is a source column. It may be dynamic content, such as an earlier activity’s rows.',
  }),
});

/**
 * #1600 OR41 C2b — Inline rows' `content` as rows, or why it is not: a JSON
 * array (as text, or already an array when a whole-value `${}` resolved to one)
 * whose every item is an object. An empty array is zero rows. The ONE reading,
 * for the save gate (literal content), dispatch (resolved content) and the
 * reader.
 */
export function inlineRowsOf(
  content: unknown,
): { rows: readonly Record<string, unknown>[] } | { error: string } {
  let value = content;
  if (typeof content === 'string') {
    try {
      value = JSON.parse(content);
    } catch (err) {
      return {
        error: `the rows are not valid JSON (${err instanceof Error ? err.message : String(err)})`,
      };
    }
  }
  if (!Array.isArray(value)) {
    return { error: 'the rows must be a JSON array of objects, such as [{"id": 1}]' };
  }
  const bad = value.findIndex((v) => typeof v !== 'object' || v === null || Array.isArray(v));
  if (bad !== -1) {
    return { error: `row ${bad + 1} is not a JSON object, so it names no columns` };
  }
  return { rows: value as Record<string, unknown>[] };
}

/**
 * #1405 OR14 — `parquet`: a Parquet file on an `fs` store. Only a path: the
 * file carries its own column names, types, nulls and compression. A copy
 * writes each column with the type its mapping declares (`file-sink.ts`).
 */
export const parquetDatasetConfigSchema = z.object({
  /** Confined against the `fs` connection's `roots` at DISPATCH (§8). */
  path: presented(singleLine(z.string()).min(1), {
    title: 'File path',
    description:
      'An absolute path inside one of the connection’s allowed folders, or one relative to the first.',
  }),
});

/**
 * The config shape for a kind whose READER has not been built yet.
 *
 * Explicitly permissive — `z.looseObject` KEEPS unknown keys, where a bare
 * `z.object({})` would strip them. That difference matters: M2 already ships the
 * `delimited` and `excel` kinds in the address vocabulary (portability has to
 * round-trip them), so a config authored today must survive a parse unchanged
 * rather than come back empty.
 *
 * Permissive here is NOT fail-open, because this schema is never the gate. The
 * gate is `IMPLEMENTED_DATASET_KINDS`: the reader consults that positive fact
 * and refuses a kind it cannot read, so "no reader yet" is a stated refusal
 * rather than an empty shape that happens to validate everything.
 *
 * **AS OF #1215 IT HAS NO CONSUMER IN `DATASET_CONFIG_SCHEMAS`**, because M11
 * gave the last kind a real schema. It is KEPT rather than deleted, and the
 * argument is not sentiment: this record is `Record<DatasetKind, …>` and
 * therefore TOTAL, so kind #5 must supply something on the day it joins
 * `DatasetKindSchema` — and what it must supply is a `looseObject` and not a
 * `z.object({})`, which is a distinction that took a portability round-trip to
 * learn and would be re-learned the hard way if the only record of it were
 * deleted. `dataset-config.test.ts` pins both the emptiness and the round-trip
 * property, so the state is asserted out loud rather than left to be noticed.
 */
export const unimplementedDatasetConfigSchema = z.looseObject({});

/**
 * Every kind's dataset-config schema, keyed by kind.
 *
 * Typed `Record<DatasetKind, …>` for the same reason
 * `CONNECTION_CONFIG_SCHEMAS` is: adding a kind to `DatasetKindSchema` without
 * giving it a config schema is then a TYPE ERROR. That is M2's own lesson —
 * "the pin precedes the kind, deliberately" — applied one layer down.
 */
export const DATASET_CONFIG_SCHEMAS: Record<DatasetKind, z.ZodObject> = {
  delimited: delimitedDatasetConfigSchema,
  excel: excelDatasetConfigSchema,
  table: tableDatasetConfigSchema,
  query: queryDatasetConfigSchema,
  json: jsonDatasetConfigSchema,
  jsonl: jsonlDatasetConfigSchema,
  parquet: parquetDatasetConfigSchema,
  inline: inlineRowsDatasetConfigSchema,
};

/**
 * #1144 — dataset config keys a node may NEVER override per dispatch, whatever
 * the dataset's `parameters` allowlist says. The dataset twin of
 * `CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`, consulted by the executor's merge.
 *
 * - `table`: `schema` and `table` are SQL IDENTIFIERS. §8 of the data-movement
 *   spec makes them literal-only at save, because by the time a value reaches
 *   the adapter an interpolated name is an ordinary string and nothing can tell
 *   it came from an expression. An override is exactly that `${}`, one layer
 *   down — and even a well-formed identifier would let a trigger-influenced
 *   value re-point an overwriting sink at any table the store can reach.
 * - `query`: `sql` is the statement TEXT, and §8's whole guarantee is that no
 *   `${}` reaches SQL as text. Its `parameters` (the BIND values) stay
 *   overridable: they bind as parameters, which is what they are for.
 * - `delimited`/`excel`: nothing. `path` resolves inside the connection's
 *   `roots`, and `roots` is non-overridable on the CONNECTION, so the
 *   confinement does not rest on the dataset at all.
 *
 * An exhaustive `Record`, so a new kind without a decision is a compile error.
 */
export const DATASET_NON_OVERRIDABLE_CONFIG_KEYS: Record<DatasetKind, readonly string[]> = {
  delimited: [],
  excel: [],
  table: ['schema', 'table'],
  query: ['sql'],
  // #1405 — `delimited`'s reason: the path is confined by the connection.
  json: [],
  jsonl: [],
  parquet: [],
  // #1600 C2b — never a saved dataset, so never overridden; nothing in it
  // reaches SQL or a path.
  inline: [],
};

/** Whether `key` is one no per-dispatch override may set on a `kind` dataset. */
export function isNonOverridableDatasetConfigKey(kind: DatasetKind, key: string): boolean {
  return DATASET_NON_OVERRIDABLE_CONFIG_KEYS[kind].includes(key);
}

/**
 * The dataset kinds a reader exists for — M4's `table` and `query`, and M7's
 * `delimited` (#1167, the slice that wired the `fs` copy arm).
 *
 * A POSITIVE fact, and that is the point: the alternative (infer "unimplemented"
 * from a permissive schema) would make the refusal an accident of shape, so a
 * kind whose real schema happened to be permissive would silently become
 * readable. `excel` joined at M11 slice 2 (#1215) — the slice that shipped
 * `connectors/excel-io.ts`, which is what "a reader exists" means here.
 *
 * IT NOW SPANS EVERY KIND, which makes two things true that were not before and
 * neither is a reason to delete it. First, the consumers that BRANCH on it
 * (`DatasetsPage.tsx`'s JSON fallback, `datasetConfigAdvisory`'s no-reader note)
 * have no reachable false case left; they are kept, because kind #5 arrives
 * with no reader on its first day and the alternative is re-deriving the
 * convention then. Second, this set is momentarily indistinguishable from the
 * enum — so `dataset-config.test.ts` pins it as a LITERAL LIST rather than
 * against `DatasetKindSchema.options`. Set-equality against the enum would tell
 * the next maintainer that the way to make the pin green is to add their new
 * kind to this set, which is precisely the lie a positive fact exists to
 * prevent.
 *
 * IT IS "A READER EXISTS", NOT "THIS STORE READS IT", and the distinction stopped
 * being academic the moment this set held kinds from two different stores. A
 * store adapter that used this as a proxy for its OWN vocabulary would, from
 * #1167 on, accept a `delimited` dataset and then try to parse its config as a
 * table target — the right refusal for the wrong reason, or none at all. Both
 * store readers therefore name their own kinds literally (`sqlite.ts`'s
 * `statementFor`, `delimited-io.ts`'s `prepareRead`), and this set answers only
 * the question it is named for.
 */
export const IMPLEMENTED_DATASET_KINDS: ReadonlySet<DatasetKind> = new Set<DatasetKind>([
  'table',
  'query',
  'delimited',
  'excel',
  // #1405 OR14 — `connectors/json-io.ts` and `connectors/parquet-io.ts`.
  'json',
  'jsonl',
  'parquet',
  // #1600 OR41 C2b — `connectors/inline-rows.ts`, a rows Copy's own reader.
  'inline',
]);

/** Whether a reader exists for `kind` (`IMPLEMENTED_DATASET_KINDS`). */
export function datasetKindIsImplemented(kind: DatasetKind): boolean {
  return IMPLEMENTED_DATASET_KINDS.has(kind);
}

/**
 * #1120 — what this kind's own schema says about a dataset's `config`, as ONE
 * operator-facing sentence, or `null` when it has nothing to say.
 *
 * ADVISORY, never a gate, on `connectionConfigAdvisory`'s precedent and for its
 * stated reason: every shape this reports is one the server stores TODAY
 * (`routes/datasets.ts` parses the ROW schema and keeps `config` verbatim, and
 * `workspace-apply.ts` writes it verbatim on git import). Hardening it into a
 * refusal would make an already-stored row unsaveable after an unrelated rename,
 * and would need a decision about pre-existing rows and about git import that is
 * a bigger question than this. The form must never refuse what the server
 * accepts; saying so BEFORE a run fails is the whole point.
 *
 * The gate that does exist is at DISPATCH — the reader parses the same schema
 * before it touches a store (§8) — so this closes the gap between "saved" and
 * "learned about when a run failed", nothing more.
 */
export function datasetConfigAdvisory(
  kind: DatasetKind,
  config: Record<string, unknown>,
): string | null {
  const notes: string[] = [];

  const parsed = DATASET_CONFIG_SCHEMAS[kind].safeParse(config);
  if (!parsed.success) notes.push(formatZodIssues(parsed.error.issues));

  // A kind with no reader yet. Reported from the POSITIVE fact
  // (`IMPLEMENTED_DATASET_KINDS`), never inferred from the permissive shape of
  // `unimplementedDatasetConfigSchema` — that schema validates everything, so a
  // shape-based inference would go quiet the moment a real schema happened to be
  // permissive too. Worth saying even though the config parses: a dataset that
  // saves cleanly and then refuses every copy naming it is exactly the
  // silent-until-dispatch surprise this function exists to end.
  if (!datasetKindIsImplemented(kind)) {
    notes.push(
      `no reader exists for ${DATASET_KIND_LABELS[kind]} datasets yet, so a copy naming it is refused at dispatch`,
    );
  }

  return notes.length === 0 ? null : notes.join('; ');
}

/** The dataset-config schema for `kind`. Total over the kind enum. */
export function datasetConfigSchema(kind: DatasetKind): z.ZodObject {
  return DATASET_CONFIG_SCHEMAS[kind];
}

/**
 * #1600 OR41 C1q — why an inline source's config is not valid for its kind, as
 * one sentence, or `null`. `.strict()`: a stray key in an inline config is a
 * typo, and stripping it would run something other than what was authored. The
 * ONE definition of the rule: `validateDoc` applies it at save and the executor
 * again at dispatch, after the parameter values resolved.
 */
export function inlineDatasetConfigIssues(
  kind: DatasetKind,
  config: Record<string, unknown>,
): string | null {
  const parsed = datasetConfigSchema(kind).strict().safeParse(config);
  return parsed.success ? null : formatZodIssues(parsed.error.issues);
}

/**
 * #1600 C1q — why an inline query's SQL breaks §8's literal rule, or `null`. The
 * statement is never evaluated, so a `${` in it would reach the store as text;
 * save refuses it, and Preview applies the same rule so it never shows rows for
 * a source that cannot be saved. The executor does not re-apply it: a stored doc
 * that bypassed save still runs the literal text, never an evaluated one.
 *
 * #1478 — an inline file's `path` likewise: only an inline query's `parameters`
 * are ever evaluated (`resolveInlineDatasets`), so a `${` in a path would be
 * read as part of the file name. A path that changes per run is a saved dataset
 * with a `path` parameter.
 */
export function inlineLiteralIssue(
  kind: DatasetKind,
  config: Record<string, unknown>,
): string | null {
  const sql = config['sql'];
  if (kind === 'query' && typeof sql === 'string' && sql.includes('${')) {
    return "an inline query's SQL stays literal, so '${' in it is never evaluated — write :name in the SQL and bind the value in its parameters";
  }
  const path = config['path'];
  if (kind === 'delimited' && typeof path === 'string' && path.includes('${')) {
    return "an inline file's path stays literal, so '${' in it is never evaluated — for a path that changes per run, save it as a dataset with a path parameter";
  }
  return null;
}

/**
 * #1600 OR41 C2b — why Inline rows' literal `content` is not rows, or `null`.
 * Content holding a `${}` is judged at dispatch, once it has resolved; the rest
 * is judged at save, so a typo is told to the author rather than a run.
 */
export function inlineRowsContentIssue(
  kind: DatasetKind,
  config: Record<string, unknown>,
): string | null {
  const content = config['content'];
  if (kind !== 'inline' || typeof content !== 'string' || content.includes('${')) return null;
  const read = inlineRowsOf(content);
  return 'error' in read ? `the inline rows are not valid: ${read.error}` : null;
}

/**
 * #1478 OR30 — the inline source kinds an activity reads: its own source kinds
 * (`datasetKinds.source`) that have an inline form, with an inline FILE for
 * Copy alone. Get metadata addresses a file by its own path, so an inline
 * Delimited source there would be a second way to name one thing; Lookup keeps
 * its saved file datasets until a slice asks for more. One rule for the save
 * gate, the executor and the Source tab's Use choice.
 */
export function inlineSourceKindsFor(
  activityType: string,
  sourceKinds: readonly DatasetKind[],
): InlineDatasetKind[] {
  return INLINE_DATASET_KINDS.filter((k) =>
    // #1600 C2b — Inline rows read no store, so they follow no source kind of
    // the activity's: they are a rows Copy's own.
    k === 'inline'
      ? activityType === COPY_ACTIVITY_TYPE
      : sourceKinds.includes(k) && (k !== 'delimited' || activityType === COPY_ACTIVITY_TYPE),
  );
}

/** Every kind, in the enum's own order. */
export const DATASET_KINDS: readonly DatasetKind[] = DatasetKindSchema.options;

/**
 * #1600 OR41 C2b — the kinds a SAVED dataset may be: every kind but Inline
 * rows, which live in a node and in no store. The form's kind picker reads this,
 * and `routes/datasets.ts` refuses the rest.
 */
export const SAVED_DATASET_KINDS: readonly DatasetKind[] = DATASET_KINDS.filter(
  (k) => k !== 'inline',
);

/**
 * #1145 — which store kinds a dataset of each kind can actually live in.
 *
 * `Dataset.connectionId` is checked for EXISTENCE and OWNERSHIP on write
 * (`routes/datasets.ts` → `requireOwnedConnection`) and for nothing else, so a
 * `table` dataset may name an `anthropic_api` connection and the server stores
 * it. This is the fact that was missing to say so.
 *
 * WHERE EACH ROW COMES FROM, because half of it was called unsettled when the
 * ticket was filed and only two thirds of that was still true:
 * - `table`, `query` → a SQL store. §2.6's store-connection table names exactly
 *   two, `sqlite` and `postgres`. Both are now in `ConnectionKindSchema` (#1189,
 *   M10 slice 1), and `postgres` is STILL NOT LISTED HERE — see the next
 *   paragraph, because that is a decision, not the lag it used to be.
 * - `delimited` → `fs`. SETTLED: §12's M7 row is "`delimited` dataset kind over
 *   the existing `fs` connection", §7 ② says "`fs` becomes a store when
 *   `delimited` lands", and `registry.ts`'s `copy` entry already says in prose
 *   that "a `delimited` dataset lives on an `fs` connection".
 * - `excel` → `fs`. RESTATED, not inferred, as of M11 slice 2 (#1215): this
 *   entry was flagged as an inference because M11's row named no connection,
 *   and the slice that built the kind is the one that owed a confirmation. It
 *   is confirmed. `excelDatasetConfigSchema` takes a `path` and nothing else a
 *   store could be, `excel-io.ts` re-parses `fsConnectionConfigSchema` and
 *   confines against its `roots`, and `fs-connection.ts`'s `FS_DATASET_KINDS`
 *   is the other half of the same fact. The original support (§2.5 — format
 *   lives on the dataset BECAUSE one folder holds CSV and Excel side by side)
 *   was right.
 *
 * WHY `postgres` IS PRESENT ON `table`/`query` (#1190, M10 slice 2). Slice 1
 * deliberately held it out, because listing a store here is what lets an
 * operator author a dataset against it: the form stops warning,
 * `datasetConnectionKindAdvisory` falls silent, and the dataset saves clean.
 * With no reader, every such dataset would then have failed at dispatch — the
 * trap §12's M5 row was split four ways to avoid. Slice 2 is the commit that
 * removes that objection: it ships the `CopyIo` READER (`describeSource`,
 * `readBatches`, `sourceCoercion`) and `resolveDatasetAddress`, so the binding
 * and the thing that honours it land together, exactly as slice 1 promised.
 *
 * Whether a store can be WRITTEN is a different list: `copy`'s
 * `sinkConnectionKinds` (`catalog/registry.ts`). Postgres joined it at slice 3a
 * (#1196), with its writer; `fs` joined it at #1405, with the delimited writer.
 *
 * `Record<DatasetKind, …>` makes a new DATASET kind a compile error, as
 * `DATASET_CONFIG_SCHEMAS` does. It cannot do the same for a new CONNECTION
 * kind, which is the direction that would make this lie: when `postgres` joins
 * the enum, a perfectly good `table` dataset on a postgres store would be told
 * to expect `sqlite`. A docblock cannot prevent that, so the test file pins
 * `ConnectionKindSchema.options` against a literal list — adding a connection
 * kind reds this module, which is M2's "the pin precedes the kind" convention
 * pointed at the axis that actually needs it.
 */
export const DATASET_CONNECTION_KINDS: Record<DatasetKind, readonly ConnectionKind[]> = {
  // #1404 OR13 S1 — `s3` holds delimited files, read by the same parser.
  // #1404 OR13 S4a — and `azure_blob`, on the same parser; S5a `gcs` likewise.
  delimited: ['fs', 's3', 'azure_blob', 'gcs'],
  excel: ['fs'],
  // #1406 OR15 S4b — `mysql` holds both, read by `connectors/mysql.ts`.
  table: ['sqlite', 'postgres', 'mysql'],
  query: ['sqlite', 'postgres', 'mysql'],
  json: ['fs'],
  jsonl: ['fs'],
  parquet: ['fs'],
  // #1600 OR41 C2b — Inline rows read no store: a rows Copy binds its source
  // end to any store it can dispatch on, and reads nothing from it. #1404 S3a —
  // `s3` too, so Inline rows can be copied into an S3 object.
  // #1404 S4b — `azure_blob` too, for the same reason. #1406 OR15 S4c — and
  // `mysql`, so Inline rows can be copied into a MySQL table.
  inline: ['sqlite', 'postgres', 'fs', 's3', 'azure_blob', 'mysql'],
};

/**
 * #1145 — whether this dataset's kind agrees with the kind of store it names,
 * as ONE operator-facing sentence, or `null` when it has nothing to say.
 *
 * A SEPARATE function rather than a branch inside `datasetConfigAdvisory`, which
 * is what #1145 literally asked for. That function's whole signature is
 * `(kind, config)`: it judges a dataset against its OWN config and needs nothing
 * else. This question needs the store's kind, so folding it in would widen that
 * signature to carry a parameter half its logic ignores, and would fuse two notes
 * that must be able to fire independently — the `delimited`-on-`sqlite` case is
 * BOTH unreadable and mis-stored, and the operator needs to be told both.
 *
 * ADVISORY, never a gate, for `datasetConfigAdvisory`'s reason above: the server
 * stores these rows today, so refusing one here would make an already-saved
 * dataset unsaveable after an unrelated rename, and the form must never refuse
 * what the server accepts.
 *
 * WHAT REFUSES AT DISPATCH, stated precisely because the obvious guess is wrong.
 * A mismatched pair cannot reach a reader with a poor message — it cannot reach
 * a reader at all. Two refusals form a pincer, and which one fires depends on
 * what the copy NODE bound:
 * - node bound the non-store connection → `CONNECTION_KIND_INVALID`
 *   (`run/executor.ts:401`), because `copy` declares `connectionKinds:
 *   ['sqlite']` and the executor resolves the CONNECTION (`:1098`, `:1124`)
 *   before it resolves any dataset (`:1194`, `:1223`);
 * - node bound the store, dataset names the non-store →
 *   `DATASET_CONNECTION_MISMATCH` (`run/executor.ts:629`), the identity check.
 * Both are `permanent`. So dispatch is fail-SAFE and this closes a diagnostics
 * gap, not a correctness hole. That property is INHERITED, not owned: it holds
 * while `copy.connectionKinds` lists store kinds only. An activity that accepted
 * a non-store connection would drop the first arm, and this advisory would then
 * be the only thing that had ever mentioned the mismatch.
 *
 * A `null` `connectionKind` — no connection selected, or one that no longer
 * exists — says NOTHING, deliberately. The form already has its own notes for
 * both of those states, and a second sentence derived from a connection nobody
 * resolved would be a complaint invented on a fact that was never established.
 * Those notes are cited by their GUARD rather than by line — `DatasetsPage.tsx`
 * renders one under `connections.length === 0` and one under `boundIsUnresolved`.
 * The line numbers this docblock first carried were already stale by the time it
 * was committed, because the block it cites sits BELOW the code the same commit
 * inserted. A name survives that; a line number re-rots on the next edit.
 */
export function datasetConnectionKindAdvisory(
  kind: DatasetKind,
  connectionKind: ConnectionKind | null,
): string | null {
  if (connectionKind === null) return null;
  const expected = DATASET_CONNECTION_KINDS[kind];
  if (expected.includes(connectionKind)) return null;
  // Kinds by their display names (#1436), which is what the form's Kind and
  // Connection pickers show. The executor reuses it for an inline source's
  // refusal (#1600 C1q), whose message an operator reads in the run. Phrased so no
  // kind name follows an indefinite article: "Excel workbook", "Anthropic API",
  // "Agent CLI" and "OpenAI API" are vowel-initial, so "a ${kind} dataset ... a
  // ${connectionKind} connection" would misread for a third of the matrix, and
  // restructuring beats an `an`-aware helper re-litigated for every kind added.
  const stores = expected.map((store) => `“${CONNECTION_KIND_LABELS[store]}”`).join(' or ');
  return `dataset kind “${DATASET_KIND_LABELS[kind]}” lives in a store of kind ${stores}, but this one names a connection of kind “${CONNECTION_KIND_LABELS[connectionKind]}”`;
}
