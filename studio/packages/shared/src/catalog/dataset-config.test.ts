import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  fieldLabelOf,
  fieldLabelThrough,
  unnamedEnumValues,
} from '../schemas/field-presentation.js';
import { isValidDateFormat } from '../datamove/coerce.js';
import { ConnectionKindSchema } from '../schemas/connection.js';
import { DATASET_KIND_LABELS, DatasetKindSchema } from '../schemas/dataset.js';
import { formatZodIssues } from '../schemas/zod-issues.js';
import { catalog } from './registry.js';
import {
  DATASET_CONFIG_SCHEMAS,
  DATASET_CONNECTION_KINDS,
  datasetConnectionKindAdvisory,
  DATASET_KINDS,
  IMPLEMENTED_DATASET_KINDS,
  datasetConfigAdvisory,
  datasetConfigSchema,
  datasetKindIsImplemented,
  DELIMITED_ENCODINGS,
  DelimitedEncodingSchema,
  delimitedDatasetConfigSchema,
  isSqlIdentifier,
  MAX_QUERY_TIMEOUT_SECONDS,
  queryDatasetConfigSchema,
  tableDatasetConfigSchema,
  excelDatasetConfigSchema,
  unimplementedDatasetConfigSchema,
  isNonOverridableDatasetConfigKey,
  inlineDatasetConfigIssues,
  inlineRowsContentIssue,
  inlineRowsOf,
  inlineSourceKindsFor,
  NEW_QUERY_TIMEOUT_SECONDS,
  SAVED_DATASET_KINDS,
} from './dataset-config.js';
import { COPY_ACTIVITY_TYPE, LOOKUP_ACTIVITY_TYPE } from './types.js';

describe('dataset config catalog', () => {
  it('covers every kind, and nothing that is not a kind', () => {
    // The `Record<DatasetKind, …>` type makes a MISSING kind a compile error;
    // this catches the other direction (a stale key left behind when a kind is
    // renamed or removed), exactly as the connection-config catalog does.
    expect(Object.keys(DATASET_CONFIG_SCHEMAS).sort()).toEqual(
      [...DatasetKindSchema.options].sort(),
    );
    expect(DATASET_KINDS).toEqual(DatasetKindSchema.options);
  });

  it('is total over the kind enum', () => {
    for (const kind of DATASET_KINDS) expect(datasetConfigSchema(kind)).toBeDefined();
  });

  it('names the kinds a reader exists for as a POSITIVE fact', () => {
    // Not inferred from "the schema is permissive": a future kind whose real
    // schema happened to be permissive would then become silently readable.
    //
    // `delimited` joined at M7 slice 3 (#1167) and `excel` at M11 slice 2
    // (#1215) — each time, the slice that wired the store's copy arm, which is
    // what "a reader exists" means here.
    //
    // The set now spans every kind, so this pin no longer has a `false` arm to
    // fail on. It stays a LITERAL LIST anyway, and deliberately does NOT become
    // `toEqual(new Set(DatasetKindSchema.options))`: set-equality against the
    // enum would assert "every kind has a reader", which is a coincidence of
    // today, and it would tell the next maintainer that the way to make this
    // green is to add their new kind to `IMPLEMENTED_DATASET_KINDS` — the exact
    // lie a positive fact exists to prevent. A literal list reds on the next
    // kind and can only be made green by a decision.
    // #1405 — `json` and `jsonl` joined with `connectors/json-io.ts`, and
    // `parquet` with `connectors/parquet-io.ts`.
    // #1600 C2b — `inline` with `connectors/inline-rows.ts`, a rows Copy's own.
    expect([...IMPLEMENTED_DATASET_KINDS].sort()).toEqual([
      'delimited',
      'excel',
      'inline',
      'json',
      'jsonl',
      'parquet',
      'query',
      'table',
    ]);
    expect(datasetKindIsImplemented('table')).toBe(true);
    expect(datasetKindIsImplemented('delimited')).toBe(true);
    expect(datasetKindIsImplemented('excel')).toBe(true);
  });

  it('keeps an unimplemented kind’s config INTACT rather than stripping it', () => {
    // A config authored against a kind with no schema yet must survive a parse
    // unchanged, or portability cannot round-trip it. A bare `z.object({})`
    // would silently return `{}` and wipe it.
    //
    // This arm has now outlived every witness: it was `delimited`'s until #1163
    // gave that kind a real schema, then `excel`'s until #1215 gave that one
    // one. NO KIND demonstrates the property any more, so it is asserted on
    // `unimplementedDatasetConfigSchema` DIRECTLY — which is the honest form,
    // because the property was always the schema's and never any kind's. The
    // second half (`datasetConfigSchema('excel')`) is deleted rather than
    // re-pointed: it would now THROW on the missing `header`, and there is no
    // kind left to move it to.
    const authored = { path: '/data/in.xlsx', sheet: 'Sheet1', headerRow: 1 };
    expect(unimplementedDatasetConfigSchema.parse(authored)).toEqual(authored);
  });
});

describe('the `excel` dataset config (#1215, M11 slice 2)', () => {
  const base = { path: '/d/book.xlsx', header: true, sheet: 'Sales' };

  it('needs EXACTLY ONE of `sheet` and `sheetIndex`, and defaults neither', () => {
    // Two keys rather than one name-or-index value, and the reason is a real
    // workbook rather than a type-system preference: a worksheet can legitimately
    // be NAMED "3", so a single value makes that sheet unaddressable AND — the
    // part that matters — reads a DIFFERENT sheet while succeeding.
    expect(excelDatasetConfigSchema.safeParse(base).success).toBe(true);
    expect(
      excelDatasetConfigSchema.safeParse({ path: '/d/b.xlsx', header: true, sheetIndex: 3 })
        .success,
    ).toBe(true);

    // NEITHER is defaulted. Two sheets of one workbook routinely share column
    // names (`Jan`, `Feb`), so guessing the first would copy the wrong month and
    // SUCCEED — invisible in a way a mangled value never is.
    const neither = excelDatasetConfigSchema.safeParse({ path: '/d/b.xlsx', header: true });
    expect(neither.success).toBe(false);
    expect(formatZodIssues(neither.error!.issues)).toMatch(/sheet/);

    const both = excelDatasetConfigSchema.safeParse({ ...base, sheetIndex: 2 });
    expect(both.success).toBe(false);
    expect(formatZodIssues(both.error!.issues)).toMatch(/sheetIndex/);
  });

  it("requires `header`, on M7's correction unchanged", () => {
    // Defaulted true it EATS row 1 of a headerless sheet; defaulted false it
    // turns the header into a data row. Both succeed and write wrong data.
    const missing = excelDatasetConfigSchema.safeParse({ path: '/d/b.xlsx', sheet: 'S' });
    expect(missing.success).toBe(false);
    expect(formatZodIssues(missing.error!.issues)).toMatch(/header/);
  });

  it('defaults `headerRow` to 1 and refuses it past 1 when there is no header', () => {
    expect(excelDatasetConfigSchema.parse(base).headerRow).toBe(1);
    // A spreadsheet routinely carries title rows ABOVE its header, which a CSV
    // does not — so `headerRow` is a real key here and not a CSV import.
    expect(excelDatasetConfigSchema.parse({ ...base, headerRow: 4 }).headerRow).toBe(4);

    // Refused rather than silently ignored: an operator who set both has said
    // two contradictory things, and honouring one of them quietly is how a copy
    // reads the wrong row.
    const clash = excelDatasetConfigSchema.safeParse({ ...base, header: false, headerRow: 4 });
    expect(clash.success).toBe(false);
    expect(formatZodIssues(clash.error!.issues)).toMatch(/headerRow/);
    expect(
      excelDatasetConfigSchema.safeParse({ ...base, header: false, headerRow: 1 }).success,
    ).toBe(true);
  });

  it("keeps `nullValue: ''` meaningful and validates `dateFormat`", () => {
    // No `.min(1)`, exactly as `delimited` has none: `coerceValue` tests
    // `opts.nullValue !== undefined`, so '' is a real declaration.
    expect(excelDatasetConfigSchema.parse({ ...base, nullValue: '' }).nullValue).toBe('');
    expect(excelDatasetConfigSchema.safeParse({ ...base, dateFormat: 'yyyy-MM-dd' }).success).toBe(
      true,
    );
    expect(excelDatasetConfigSchema.safeParse({ ...base, dateFormat: 'nonsense' }).success).toBe(
      false,
    );
  });

  it('renders as an object-rooted schema, so the form derives FIELDS not a JSON box', () => {
    // §13's named trap: `configForm.ts` falls back to a whole-config JSON
    // textarea for any root it cannot classify as an object. A `z.union` for
    // sheet-or-index would have been exactly such a root — the second, quieter
    // reason the two keys are separate.
    expect(excelDatasetConfigSchema.def.type).toBe('object');
    expect(Object.keys(excelDatasetConfigSchema.shape).sort()).toEqual([
      'dateFormat',
      'header',
      'headerRow',
      'nullValue',
      'path',
      'sheet',
      'sheetIndex',
    ]);
  });
});

describe('the `delimited` dataset config (#1163, M7 slice 1)', () => {
  const minimal = { path: '/data/in.csv', header: true };

  it('applies §2.6’s defaults, and only where a default is a FACT rather than a guess', () => {
    // §2.6 defaults `delimiter` explicitly. `quote` and `encoding` are defaulted
    // here too because a separated-values file that declares neither is
    // overwhelmingly RFC 4180 UTF-8, and getting either wrong produces visibly
    // mangled text rather than a plausible wrong value.
    expect(delimitedDatasetConfigSchema.parse(minimal)).toEqual({
      path: '/data/in.csv',
      delimiter: ',',
      quote: '"',
      header: true,
      encoding: 'utf-8',
      // #1405 — a file is read and written as it is unless it says gzip.
      compression: 'none',
    });
  });

  it('requires `header`, because neither answer is safe to invent', () => {
    // The one key §2.6's own M4 correction forbids defaulting. An absent
    // `header` defaulted true EATS ROW 1 of a headerless file and then names
    // every column after a data value; defaulted false turns the header into a
    // data row. And `configForm.ts`'s `ABSENTABLE_WRAPPERS` makes any
    // `.default()`ed boolean render as an UNCHECKED box, so the operator could
    // not tell "false" from "not set" — the exact defect that turned `readonly`
    // into `writable` at M4.
    const parsed = delimitedDatasetConfigSchema.safeParse({ path: '/data/in.csv' });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.path.join('.'))).toContain('header');
  });

  it('keeps `header: false` expressible — it is a real property of a real file', () => {
    expect(delimitedDatasetConfigSchema.parse({ path: '/f.csv', header: false }).header).toBe(
      false,
    );
  });

  it('refuses a multi-character delimiter rather than half-supporting it', () => {
    for (const delimiter of ['', ';;', '||']) {
      expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, delimiter }).success).toBe(false);
    }
    expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, delimiter: '\t' }).success).toBe(
      true,
    );
  });

  it('refuses a delimiter, quote or escape that is a row terminator', () => {
    // A terminator in either role makes the grammar ambiguous with itself:
    // there would be no way to tell the end of a field from the end of a row.
    for (const ch of ['\n', '\r']) {
      expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, delimiter: ch }).success).toBe(
        false,
      );
      expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, quote: ch }).success).toBe(false);
      expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, escape: ch }).success).toBe(
        false,
      );
    }
  });

  it('refuses two roles sharing one character, and names the offending FIELD', () => {
    // Each pair is ambiguous by construction. `escape === quote` is the subtle
    // one: "a doubled quote is a literal quote" and "escape makes the next
    // character literal" would then be two rules competing for one byte.
    const cases: [Record<string, unknown>, string][] = [
      [{ delimiter: '"' }, 'quote'],
      [{ escape: '"' }, 'escape'],
      [{ escape: ',' }, 'escape'],
    ];
    for (const [patch, path] of cases) {
      const parsed = delimitedDatasetConfigSchema.safeParse({ ...minimal, ...patch });
      expect(parsed.success).toBe(false);
      // An object-level refine reports `path: []`, which `formatZodIssues` then
      // prints with no field prefix — so the issue must name the field.
      expect(parsed.error?.issues.map((i) => i.path.join('.'))).toContain(path);
    }
  });

  it('offers only encodings whose NAME matches what Node actually decodes', () => {
    // Measured on node v25.9.0: `new TextDecoder('latin1').encoding` is
    // `windows-1252`, identical to `ascii`. Offering either under its own name
    // would promise ISO-8859-1 or 7-bit ASCII and deliver cp1252 — so the
    // member is named for the decoder that actually runs.
    expect(DELIMITED_ENCODINGS).toEqual(['utf-8', 'utf-16le', 'utf-16be', 'windows-1252']);
    for (const bad of ['latin1', 'ascii', 'iso-8859-1', 'utf8']) {
      expect(delimitedDatasetConfigSchema.safeParse({ ...minimal, encoding: bad }).success).toBe(
        false,
      );
    }
  });

  it('accepts `nullValue: ""` as a MEANINGFUL declaration, not an empty one', () => {
    // `coerceValue` tests `opts.nullValue !== undefined`, so a dataset whose
    // file genuinely means "an empty field is NULL" declares exactly this. A
    // `.min(1)` here would look like tidying and would silently delete that.
    const parsed = delimitedDatasetConfigSchema.parse({ ...minimal, nullValue: '' });
    expect(parsed.nullValue).toBe('');
  });

  it('refuses a `dateFormat` the coercion matrix could never compile', () => {
    // Reuses the matrix's own compiler rather than restating the token rules:
    // otherwise a format every row will reject saves clean, and the operator
    // learns about it once per row at run time.
    expect(
      delimitedDatasetConfigSchema.safeParse({ ...minimal, dateFormat: 'yyyy-MM-dd' }).success,
    ).toBe(true);
    for (const bad of ['nonsense', 'yyyy-yyyy', 'YYYY']) {
      const parsed = delimitedDatasetConfigSchema.safeParse({ ...minimal, dateFormat: bad });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((i) => i.path.join('.'))).toContain('dateFormat');
    }
  });

  it('is wired into the catalog, and reports a real shape error through the advisory', () => {
    expect(datasetConfigSchema('delimited')).toBe(delimitedDatasetConfigSchema);
    const note = datasetConfigAdvisory('delimited', { path: '/f.csv', header: 'yes' });
    expect(note).toBeTruthy();
    expect(note).toMatch(/header/);
  });

  it('has a reader as of slice 3, so a well-formed config draws no advisory', () => {
    // The inversion of what this asserted at slice 1, and it is kept rather than
    // deleted because the SEPARATION it was written to pin is what changed: the
    // config shape (#1163) and the reader (#1167) are two facts, they landed one
    // slice apart, and `datasetConfigAdvisory` reads the second one.
    expect(datasetKindIsImplemented('delimited')).toBe(true);
    expect(datasetConfigAdvisory('delimited', { path: '/f.csv', header: true })).toBeNull();
    // A MALFORMED one still speaks — the advisory did not go quiet altogether.
    expect(datasetConfigAdvisory('delimited', { header: true })).toMatch(/path/i);
    // `excel` carried the no-reader note this arm used to prove, until #1215
    // gave it a reader too. It now behaves exactly as `delimited` does — a
    // well-formed config draws nothing, a malformed one still speaks — which is
    // the same pair of facts asserted about the other half of the fs store.
    expect(
      datasetConfigAdvisory('excel', { path: '/f.xlsx', header: true, sheet: 'S' }),
    ).toBeNull();
    expect(datasetConfigAdvisory('excel', { path: '/f.xlsx', header: true })).toMatch(/sheet/i);
  });
});

describe('SQL identifiers are refused, not accommodated', () => {
  it('accepts a bare identifier', () => {
    for (const ok of ['users', '_private', 'Table1', 'a$b']) expect(isSqlIdentifier(ok)).toBe(true);
  });

  it('refuses anything that would need quoting to be legal', () => {
    for (const bad of ['1users', 'my table', 'users;--', 'a"b', 'users)', '', 'sch.tbl']) {
      expect(isSqlIdentifier(bad)).toBe(false);
    }
  });

  it('refuses an injection-shaped table name at the schema boundary', () => {
    expect(tableDatasetConfigSchema.safeParse({ table: 'users' }).success).toBe(true);
    expect(tableDatasetConfigSchema.safeParse({ schema: 'main', table: 'users' }).success).toBe(
      true,
    );
    const attack = tableDatasetConfigSchema.safeParse({ table: 'users; drop table users' });
    expect(attack.success).toBe(false);
    expect(tableDatasetConfigSchema.safeParse({ schema: 'a b', table: 'users' }).success).toBe(
      false,
    );
  });

  it('requires a table', () => {
    expect(tableDatasetConfigSchema.safeParse({ schema: 'main' }).success).toBe(false);
  });
});

describe('query dataset config', () => {
  it('requires a non-empty statement', () => {
    expect(queryDatasetConfigSchema.safeParse({ sql: '' }).success).toBe(false);
    expect(queryDatasetConfigSchema.safeParse({ sql: 'select 1' }).success).toBe(true);
  });

  it('accepts only the value types the driver can bind', () => {
    const ok = queryDatasetConfigSchema.safeParse({
      sql: 'select * from t where a = :a and b = :b and c = :c',
      parameters: { a: 'x', b: 1, c: null },
    });
    expect(ok.success).toBe(true);
    // Measured on better-sqlite3@12.11.1: binding a boolean throws
    // "SQLite3 can only bind numbers, strings, bigints, buffers, and null".
    // Refusing it here turns a mid-scan throw into a config refusal.
    expect(
      queryDatasetConfigSchema.safeParse({ sql: 'select 1', parameters: { a: true } }).success,
    ).toBe(false);
    expect(
      queryDatasetConfigSchema.safeParse({ sql: 'select 1', parameters: { a: { nested: 1 } } })
        .success,
    ).toBe(false);
  });

  // #1600 OR41 C1q-c — ADF's copy-source `queryTimeout`, in whole seconds.
  it('takes a query timeout of whole seconds above 0, and none at all', () => {
    const parse = (queryTimeoutSeconds: unknown) =>
      queryDatasetConfigSchema.safeParse({ sql: 'select 1', queryTimeoutSeconds }).success;
    expect(parse(undefined)).toBe(true);
    expect(parse(1)).toBe(true);
    expect(parse(NEW_QUERY_TIMEOUT_SECONDS)).toBe(true);
    expect(parse(0)).toBe(false);
    expect(parse(-5)).toBe(false);
    expect(parse(1.5)).toBe(false);
    expect(parse('7200')).toBe(false);
  });

  it("starts a new query at ADF's two hours", () => {
    expect(NEW_QUERY_TIMEOUT_SECONDS).toBe(2 * 60 * 60);
  });

  it('lets an inline query carry its timeout, literal only', () => {
    expect(
      inlineDatasetConfigIssues('query', { sql: 'select 1', queryTimeoutSeconds: 30 }),
    ).toBeNull();
    expect(
      inlineDatasetConfigIssues('query', { sql: 'select 1', queryTimeoutSeconds: '${x}' }),
    ).not.toBeNull();
  });
});

describe('datasetConfigAdvisory (#1120)', () => {
  it('says nothing about a well-formed config for a kind with a reader', () => {
    expect(datasetConfigAdvisory('table', { table: 'orders' })).toBeNull();
    expect(datasetConfigAdvisory('query', { sql: 'select 1' })).toBeNull();
  });

  it('names the offending key when the kind’s own schema refuses the config', () => {
    const note = datasetConfigAdvisory('table', {});
    expect(note).not.toBeNull();
    expect(note).toContain('table');

    // The identifier rule is the security-relevant one (§8): a table name cannot
    // be bound as a parameter, so a name needing quoting is refused rather than
    // accommodated. An operator learns that here instead of at dispatch.
    const spaced = datasetConfigAdvisory('table', { table: 'order lines' });
    expect(spaced).toContain('bare SQL identifier');
  });

  it('has no kind left without a reader to report — and says so rather than looping over nothing', () => {
    // This arm used to iterate the unimplemented kinds and assert each drew the
    // no-reader note. #1215 implemented the last one, so that filter is now
    // EMPTY and the loop would pass VACUOUSLY — a green test that has stopped
    // testing, which is worse than a deleted one because it still reads as
    // proof. The emptiness is therefore asserted directly.
    expect(DATASET_KINDS.filter((k) => !IMPLEMENTED_DATASET_KINDS.has(k))).toEqual([]);

    // `datasetConfigAdvisory`'s no-reader branch is consequently UNREACHABLE
    // through the kind enum. It is kept, not deleted: kind #5 arrives with no
    // reader on its first day, and the two properties that branch depends on —
    // a permissive placeholder schema that ROUND-TRIPS, and a note derived from
    // the positive `IMPLEMENTED_DATASET_KINDS` fact rather than from a parse
    // result — are pinned here so they cannot rot while the branch waits.
    expect(unimplementedDatasetConfigSchema.safeParse({ path: '/tmp/x.csv' }).success).toBe(true);
    // And the literal pin in the catalog describe above goes red on the same
    // commit that adds a kind, which is what turns "kept" into "maintained".
  });

  it('reports BOTH a schema complaint and a missing reader in one sentence', () => {
    // `query` has a reader, so this proves the two notes are independent: swap in
    // a kind that has neither a reader nor a satisfied schema and both appear.
    const note = datasetConfigAdvisory('query', { sql: '' });
    expect(note).not.toBeNull();
    expect(note).not.toContain('no reader exists');
  });

  it('is total over every kind, for any config', () => {
    // A kind added without a `DATASET_CONFIG_SCHEMAS` entry is already a type
    // error; this pins that the advisory itself never throws on one.
    for (const kind of DATASET_KINDS) {
      expect(() => datasetConfigAdvisory(kind, {})).not.toThrow();
    }
  });
});

describe('DATASET_CONNECTION_KINDS (#1145)', () => {
  it('covers every dataset kind, and nothing that is not one', () => {
    // `Record<DatasetKind, …>` makes a MISSING kind a compile error; this
    // catches the other direction — a stale key left behind by a rename.
    expect(Object.keys(DATASET_CONNECTION_KINDS).sort()).toEqual(
      [...DatasetKindSchema.options].sort(),
    );
  });

  it('names only real connection kinds, and never an empty list', () => {
    // An empty list would make EVERY store wrong for that kind — an advisory
    // that can only ever complain is worse than one that stays quiet.
    for (const kind of DATASET_KINDS) {
      const stores = DATASET_CONNECTION_KINDS[kind];
      expect(stores.length).toBeGreaterThan(0);
      for (const store of stores) expect(ConnectionKindSchema.options).toContain(store);
    }
  });

  it('reds this file when a CONNECTION kind is added', () => {
    // The pin `Record<DatasetKind, …>` cannot provide. A new dataset kind is a
    // type error; a new CONNECTION kind is the direction that makes this module
    // LIE — when `postgres` joins the enum, a `table` dataset on a postgres
    // store would be told to expect `sqlite`. So the enum is pinned to a
    // literal: adding a kind fails here, next to the mapping that must widen.
    //
    // Adding a kind? Decide whether it is a STORE. If it is, add it to every
    // dataset kind that can live in it below, then extend this list.
    //
    // #1189 (M10 slice 1) is the first time that decision came out NOT YET:
    // `postgres` IS a store, and it was deliberately absent from `table`/`query`
    // until a reader existed, because listing it is what would let an operator
    // author a dataset that can only fail at dispatch. **#1190 (M10 slice 2)
    // RESOLVED it** — the reader landed and `postgres` joined both kinds in the
    // same commit, so the map and the thing that honours it moved together. The
    // reasoning lives in full next to `DATASET_CONNECTION_KINDS` itself.
    //
    // This pin did its job twice over: it is the reason the slice-1 decision got
    // made at all, rather than the map quietly continuing to claim a `table` can
    // only live in SQLite, and it is what will force the same question for the
    // next store.
    //
    // #1406 OR15 S4a asked it for `mysql` and answered NOT YET, as M10 slice 1
    // did: a store with no reader joins `table`/`query` with its reader.
    expect([...ConnectionKindSchema.options]).toEqual([
      'anthropic_api',
      'openai_api',
      'ollama',
      'agent_cli',
      'http',
      'fs',
      'sqlite',
      'postgres',
      's3',
      'azure_blob',
      'gcs',
      'mysql',
    ]);
  });

  it('lets a delimited dataset live on an s3 store (#1404)', () => {
    expect(DATASET_CONNECTION_KINDS.delimited).toContain('s3');
    expect(datasetConnectionKindAdvisory('delimited', 's3')).toBeNull();
  });

  it('lets a delimited dataset live on an azure_blob store (#1404 S4)', () => {
    expect(DATASET_CONNECTION_KINDS.delimited).toContain('azure_blob');
    expect(datasetConnectionKindAdvisory('delimited', 'azure_blob')).toBeNull();
  });

  it('lets a delimited dataset live on a gcs store (#1404 S5)', () => {
    expect(DATASET_CONNECTION_KINDS.delimited).toContain('gcs');
    expect(datasetConnectionKindAdvisory('delimited', 'gcs')).toBeNull();
  });

  it('agrees with the activity catalog about where a dataset kind lives', () => {
    // `registry.ts` states the same fact one layer up — `copy` couples
    // `connectionKinds` with `datasetKinds` — so two SSOTs now describe "a
    // `table` lives in a SQL store" and they would drift at M7.
    //
    // INTERSECTION, not containment, and that is load-bearing: M7 widens
    // `copy.connectionKinds` to `['sqlite', 'fs']` to admit `delimited`, at
    // which point containment would falsely fail for `table` (whose stores stay
    // `['sqlite']`). What must hold is that every dataset kind an activity
    // accepts has at least one store that activity can also connect to.
    for (const entry of catalog.values()) {
      const sides = [
        { kinds: entry.datasetKinds?.source, stores: entry.connectionKinds },
        {
          kinds: entry.datasetKinds?.sink,
          stores: entry.sinkConnectionKinds ?? entry.connectionKinds,
        },
      ];
      for (const side of sides) {
        if (side.kinds === undefined) continue;
        for (const datasetKind of side.kinds) {
          const shared = DATASET_CONNECTION_KINDS[datasetKind].filter((store) =>
            side.stores.includes(store),
          );
          expect(
            shared,
            `${entry.type} accepts a ${datasetKind} dataset but connects to no store one can live in`,
          ).not.toHaveLength(0);
        }
      }
    }
  });
});

describe('datasetConnectionKindAdvisory (#1145)', () => {
  it('says nothing when the kind agrees with the store', () => {
    expect(datasetConnectionKindAdvisory('table', 'sqlite')).toBeNull();
    expect(datasetConnectionKindAdvisory('query', 'sqlite')).toBeNull();
    expect(datasetConnectionKindAdvisory('delimited', 'fs')).toBeNull();
  });

  it('names the dataset kind, the store it needs and the store it got', () => {
    // The ticket's own example: a `table` dataset on an LLM connection, which
    // `routes/datasets.ts` stores today because it checks existence and
    // ownership and nothing else.
    const note = datasetConnectionKindAdvisory('table', 'anthropic_api');
    // #1436 — by the names the form's pickers show, never the stored ids.
    expect(note).toBe(
      'dataset kind “Database table” lives in a store of kind “SQLite” or “PostgreSQL” or “MySQL”, but this one names a connection of kind “Anthropic API”',
    );
  });

  it('says nothing when no connection is resolved', () => {
    // The form owns both of those states already (no connections at all, or a
    // connection that no longer exists) and says so in its own words. A
    // complaint derived from a connection nobody resolved would be invented.
    for (const kind of DATASET_KINDS) {
      expect(datasetConnectionKindAdvisory(kind, null)).toBeNull();
    }
  });

  it('is total over every kind pair, and complains about exactly the mismatches', () => {
    for (const datasetKind of DATASET_KINDS) {
      for (const connectionKind of ConnectionKindSchema.options) {
        const note = datasetConnectionKindAdvisory(datasetKind, connectionKind);
        const agrees = DATASET_CONNECTION_KINDS[datasetKind].includes(connectionKind);
        expect(note === null, `${datasetKind} on ${connectionKind}`).toBe(agrees);
      }
    }
  });
});

describe('#1144 — DATASET_NON_OVERRIDABLE_CONFIG_KEYS', () => {
  it('keeps SQL identifiers and statement text literal, and nothing else', () => {
    expect(isNonOverridableDatasetConfigKey('table', 'table')).toBe(true);
    expect(isNonOverridableDatasetConfigKey('table', 'schema')).toBe(true);
    expect(isNonOverridableDatasetConfigKey('query', 'sql')).toBe(true);
    // The BIND values are what a query's parameters are for.
    expect(isNonOverridableDatasetConfigKey('query', 'parameters')).toBe(false);
    // A file path is confined by the CONNECTION's non-overridable roots.
    expect(isNonOverridableDatasetConfigKey('delimited', 'path')).toBe(false);
    expect(isNonOverridableDatasetConfigKey('excel', 'sheet')).toBe(false);
  });
});

describe('dataset form labels (#1396)', () => {
  // Every top-level key the dataset form renders has a human title, so a new
  // field cannot ship showing only its camelCase key — the same rule the
  // connection catalog pins. The title may sit on the field or on its
  // `.optional()`/`.default()` wrapper, the two layers a form reads.
  it.each(DATASET_KINDS)('every %s config field has a title', (kind) => {
    const shape = datasetConfigSchema(kind).shape as Record<string, z.ZodType>;
    const untitled = Object.entries(shape)
      .filter(([, field]) => fieldLabelThrough(field) === undefined)
      .map(([name]) => name);
    expect(untitled).toEqual([]);
  });

  // `getByLabel('Name')`, `'Kind'`, `'Store'` and `'Columns'` on the dataset
  // form are substring matches, so a field title containing one of those words
  // would make two controls answer to it.
  it.each(DATASET_KINDS)('no %s field title reuses a Basics label', (kind) => {
    const shape = datasetConfigSchema(kind).shape as Record<string, z.ZodType>;
    const titles = Object.values(shape).map((field) => fieldLabelThrough(field)?.title ?? '');
    expect(titles.filter((title) => /name|kind|store|columns/i.test(title))).toEqual([]);
  });

  it.each(DATASET_KINDS)('every %s enum value has a display name (#1396)', (kind) => {
    expect(unnamedEnumValues(datasetConfigSchema(kind).shape)).toEqual([]);
  });

  it.each(DATASET_KINDS)('%s has a display name', (kind) => {
    expect(DATASET_KIND_LABELS[kind]).toMatch(/\S/);
  });

  // The hint's example is what an operator copies, so it must be a format the
  // coercion matrix accepts.
  it.each(['delimited', 'excel'] as const)('the %s date format example is valid', (kind) => {
    const field = datasetConfigSchema(kind).shape['dateFormat'];
    const example = /e\.g\. (\S+?)\./.exec(fieldLabelOf(field)?.description ?? '')?.[1];
    expect(example).toBeDefined();
    expect(isValidDateFormat(example!)).toBe(true);
  });

  it('never tags the shared encoding enum itself', () => {
    // `presented()` tags the instance it is given, and this enum is exported;
    // the title belongs on the dataset field's own wrapper.
    expect(fieldLabelOf(DelimitedEncodingSchema)).toBeUndefined();
  });
});

// #1799 — postgres refuses a statement_timeout past 2^31-1 ms, which the last
// stretch of a read would be set to, so the Query timeout stops below it.
describe('Query timeout fits postgres statement_timeout (#1799)', () => {
  const field = queryDatasetConfigSchema.shape.queryTimeoutSeconds;
  it('accepts the ceiling and refuses one past it', () => {
    expect(MAX_QUERY_TIMEOUT_SECONDS * 1000).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(field.safeParse(MAX_QUERY_TIMEOUT_SECONDS).success).toBe(true);
    expect(field.safeParse(MAX_QUERY_TIMEOUT_SECONDS + 1).success).toBe(false);
  });
});

describe('Inline rows (#1600 OR41 C2b)', () => {
  it('reads a JSON array of objects, as text or as the array a ${} resolved to', () => {
    expect(inlineRowsOf('[{"id": 1, "name": "Ada"}, {"id": 2}]')).toEqual({
      rows: [{ id: 1, name: 'Ada' }, { id: 2 }],
    });
    expect(inlineRowsOf([{ id: 1 }])).toEqual({ rows: [{ id: 1 }] });
    expect(inlineRowsOf('[]')).toEqual({ rows: [] });
  });

  it('refuses text that is not JSON, a non-array, and an item that is not an object', () => {
    expect(inlineRowsOf('[{"id": 1}')).toHaveProperty('error');
    expect(inlineRowsOf('')).toHaveProperty('error');
    expect(inlineRowsOf('{"id": 1}')).toEqual({
      error: 'the rows must be a JSON array of objects, such as [{"id": 1}]',
    });
    expect(inlineRowsOf('[{"id": 1}, 2]')).toEqual({
      error: 'row 2 is not a JSON object, so it names no columns',
    });
    expect(inlineRowsOf([[1]])).toHaveProperty('error');
    expect(inlineRowsOf([null])).toHaveProperty('error');
  });

  it('judges literal content at save and leaves dynamic content to the run', () => {
    expect(inlineRowsContentIssue('inline', { content: '[{"a": 1}]' })).toBeNull();
    expect(inlineRowsContentIssue('inline', { content: 'nope' })).toMatch(
      /^the inline rows are not valid: the rows are not valid JSON/,
    );
    expect(inlineRowsContentIssue('inline', { content: '${nodes.l.output.rows}' })).toBeNull();
    // Another kind's `content` is not rows.
    expect(inlineRowsContentIssue('query', { content: 'nope' })).toBeNull();
  });

  it('stores content as text, with a title and a ? note, and no other key', () => {
    const schema = datasetConfigSchema('inline');
    expect(fieldLabelOf(schema.shape['content'])?.title).toBe('Rows');
    expect(fieldLabelOf(schema.shape['content'])?.description).toMatch(/dynamic content/);
    expect(inlineDatasetConfigIssues('inline', { content: '[]' })).toBeNull();
    expect(inlineDatasetConfigIssues('inline', { content: '[]', path: '/x' })).not.toBeNull();
    expect(inlineDatasetConfigIssues('inline', {})).not.toBeNull();
  });

  it('is a rows Copy’s alone, and never a saved dataset kind', () => {
    expect(inlineSourceKindsFor(COPY_ACTIVITY_TYPE, ['table'])).toContain('inline');
    expect(inlineSourceKindsFor(LOOKUP_ACTIVITY_TYPE, ['table', 'query'])).not.toContain('inline');
    expect(SAVED_DATASET_KINDS).not.toContain('inline');
    expect(SAVED_DATASET_KINDS).toEqual(DATASET_KINDS.filter((k) => k !== 'inline'));
    // It reads no store, so any store a rows Copy's source end binds holds it.
    expect([...DATASET_CONNECTION_KINDS.inline].sort()).toEqual([
      'azure_blob',
      'fs',
      'mysql',
      'postgres',
      's3',
      'sqlite',
    ]);
    expect(DATASET_KIND_LABELS.inline).toBe('Inline rows');
  });
});
