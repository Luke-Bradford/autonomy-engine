import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  SecretRefSchema,
  connectionConfigSchema,
  datasetConfigSchema,
  LLM_RECIPES,
  catalog,
  getActivity,
  llmMessageSchema,
  llmOutputSchemaSchema,
  literalText,
  partitionBoundSchema,
  presented,
  singleLine,
  ContainerSchema,
  queryDatasetConfigSchema,
} from '@autonomy-studio/shared';
import {
  assembleConfig,
  changeConfigKind,
  configDraftErrors,
  configKeyLabel,
  configEditorView,
  configToFields,
  configToJson,
  deriveConfigFields,
  deriveFieldsWithCarried,
  describeNumberRule,
  dynamicState,
  fieldSpan,
  formatFieldValue,
  numberKeypad,
  parseConfigText,
  parseFieldInput,
  payloadSignature,
  placeRowCandidate,
  readConfigDraft,
  changedConfigKeys,
  saveableConfigOf,
  schemaPrecheckCandidate,
  seedFieldInputs,
  unrepresentableFields,
  type ConfigDraft,
  type ConfigField,
} from './configForm';
import { DURATION_UNIT } from '../../lib/form/unit';

/** Look a field up by name, failing loudly rather than returning `undefined`. */
function field(fields: ConfigField[] | null, name: string): ConfigField {
  const found = fields?.find((f) => f.name === name);
  if (!found) throw new Error(`no derived field named ${name} (got ${fields?.map((f) => f.name)})`);
  return found;
}

/** The derived fields of a catalogued activity, failing loudly if it has none. */
function fieldsOf(type: string): ConfigField[] {
  const entry = getActivity(type);
  if (!entry) throw new Error(`no catalog entry for ${type}`);
  const derived = deriveConfigFields(entry.configSchema);
  if (!derived) throw new Error(`${type} derived no fields`);
  return derived;
}

describe('deriveConfigFields', () => {
  it('classifies each primitive construct by its own control', () => {
    const fields = deriveConfigFields(
      z.object({
        s: z.string(),
        n: z.number(),
        b: z.boolean(),
        e: z.enum(['low', 'high']),
        l: z.array(z.string()),
      }),
    );

    expect(field(fields, 's').kind).toBe('text');
    expect(field(fields, 'n').kind).toBe('number');
    expect(field(fields, 'b').kind).toBe('boolean');
    expect(field(fields, 'e').kind).toBe('enum');
    expect(field(fields, 'e').enumOptions).toEqual(['low', 'high']);
    expect(field(fields, 'l').kind).toBe('stringList');
  });

  it('unwraps optional / default / nullable, recording that the key may be absent', () => {
    const fields = deriveConfigFields(
      z.object({
        req: z.string(),
        opt: z.string().optional(),
        def: z.string().default('hi'),
        nul: z.string().nullable(),
      }),
    );

    expect(field(fields, 'req').optional).toBe(false);
    expect(field(fields, 'req').kind).toBe('text');
    expect(field(fields, 'opt').optional).toBe(true);
    expect(field(fields, 'opt').kind).toBe('text');
    // A defaulted key is absent-able too, and the default is offered as a hint
    // rather than written in — applying must not turn "absent" into "explicit".
    expect(field(fields, 'def').optional).toBe(true);
    expect(field(fields, 'def').kind).toBe('text');
    expect(field(fields, 'def').defaultText).toBe('hi');
    // `nullable` is seen THROUGH but does not make the key absent-able: it
    // permits the VALUE null, which is not the same as omitting the key, and
    // labelling such a field "optional" would be a lie the author acts on.
    expect(field(fields, 'nul')).toMatchObject({ kind: 'text', optional: false });
  });

  it('survives the object-level refinements the cross-field rules are written as', () => {
    // Empirically verified against zod 4.4.3: `.refine`/`.superRefine` on a
    // ZodObject return a ZodObject and PRESERVE `.shape`. `llm_call`'s schema is
    // written this way (two `.refine` + three `.superRefine`), so if this ever
    // stopped holding, the single most complex activity would silently lose its
    // whole form and fall back to the JSON hatch.
    const fields = deriveConfigFields(
      z
        .object({ a: z.string(), b: z.string().optional() })
        .refine(() => true)
        .superRefine(() => {}),
    );

    expect(fields?.map((f) => f.name)).toEqual(['a', 'b']);
  });

  it('degrades a construct it cannot render to a JSON field rather than throwing', () => {
    const fields = deriveConfigFields(
      z.object({
        nested: z.object({ x: z.string() }),
        rows: z.array(z.object({ x: z.string() })),
        nums: z.array(z.number()),
        either: z.union([z.string(), z.number()]),
        anything: z.unknown(),
      }),
    );

    for (const name of ['nested', 'rows', 'nums', 'either', 'anything']) {
      expect(field(fields, name).kind).toBe('json');
    }
  });

  it('returns null for a schema that is not object-rooted, so the caller falls back', () => {
    // Fail-safe: an un-walkable ROOT yields no form at all (the whole-config JSON
    // editor), never a partial form that silently drops the keys it missed.
    expect(deriveConfigFields(z.string())).toBeNull();
    expect(deriveConfigFields(z.union([z.object({ a: z.string() }), z.string()]))).toBeNull();
  });

  it('derives the real http_request entry, records and secret sink included', () => {
    const fields = fieldsOf('http_request');

    expect(field(fields, 'url')).toMatchObject({ kind: 'text', optional: false });
    expect(field(fields, 'method')).toMatchObject({ kind: 'text', optional: true });
    expect(field(fields, 'body')).toMatchObject({ kind: 'text', optional: true });
    // #852 item 2 — a record of headers authors as name/value ROWS.
    expect(field(fields, 'headers')).toMatchObject({
      kind: 'keyValue',
      recordValue: 'text',
      optional: true,
    });
    // The secret SINK authors as rows of header name → secret NAME, which the
    // form writes back as the inert `{$secret:name}` marker.
    expect(field(fields, 'secretHeaders')).toMatchObject({
      kind: 'keyValue',
      recordValue: 'secret',
      optional: true,
    });
  });

  it('derives a control activity too, whose loose schema is a UX pre-check only', () => {
    // `wait`'s real constraints live in `validateDoc` (`validateWaitConfig`), not
    // in this schema — `seconds` is a `z.string()` precisely so it can hold a
    // `${}` expression. The form must therefore NOT present itself as the gate:
    // it renders the loose shape, the server still refuses a bad one at save.
    // Pinned because deriving forms for the control activities silently widened
    // this ticket's surface from one activity to the whole catalog.
    expect(field(fieldsOf('wait'), 'seconds')).toMatchObject({ kind: 'text', optional: false });
    expect(field(fieldsOf('if'), 'condition')).toMatchObject({ kind: 'text', optional: false });
    expect(field(fieldsOf('switch'), 'cases')).toMatchObject({ kind: 'stringList' });
  });
});

describe('formatFieldValue', () => {
  const text: ConfigField = { name: 'url', kind: 'text', optional: false };
  const num: ConfigField = { name: 'maxTokens', kind: 'number', optional: true };
  const bool: ConfigField = { name: 'emitMessages', kind: 'boolean', optional: true };
  const list: ConfigField = { name: 'cases', kind: 'stringList', optional: false };
  const json: ConfigField = { name: 'headers', kind: 'json', optional: true };

  it('renders an absent key as an empty control', () => {
    expect(formatFieldValue(text, undefined)).toEqual({ ok: true, value: '' });
    expect(formatFieldValue(num, undefined)).toEqual({ ok: true, value: '' });
    expect(formatFieldValue(bool, undefined)).toEqual({ ok: true, value: false });
  });

  it('renders each kind into its control', () => {
    expect(formatFieldValue(text, 'https://x')).toEqual({ ok: true, value: 'https://x' });
    expect(formatFieldValue(num, 512)).toEqual({ ok: true, value: '512' });
    expect(formatFieldValue(bool, true)).toEqual({ ok: true, value: true });
    expect(formatFieldValue(list, ['a', 'b'])).toEqual({ ok: true, value: 'a\nb' });
    expect(formatFieldValue(json, { a: 1 })).toEqual({ ok: true, value: '{\n  "a": 1\n}' });
  });

  it('REFUSES a stored value whose type disagrees with its control', () => {
    // The kind comes from the SCHEMA; the stored value comes from the DOC, and a
    // doc authored by the API, imported from git, or written by an older catalog
    // can disagree. Rendering `{a:1}` into a text box would apply back as the
    // string "[object Object]" — a silent corruption on a no-op edit. So an
    // unrepresentable value is refused here and the panel forces the JSON hatch.
    expect(formatFieldValue(text, { a: 1 }).ok).toBe(false);
    expect(formatFieldValue(num, '${params.n}').ok).toBe(false);
    expect(formatFieldValue(bool, 'yes').ok).toBe(false);
    expect(formatFieldValue(list, [1, 2]).ok).toBe(false);
    expect(formatFieldValue(list, 'a,b').ok).toBe(false);
  });

  it('REFUSES a list a one-per-line control would silently alter', () => {
    // The control splits on newlines, trims, and drops blanks — so these three
    // shapes do not survive a render/parse cycle, and claiming they do would
    // corrupt them on an apply that touched a different field entirely. An
    // `llm_call.stop` sequence of "Human: " becoming "Human:" stops matching.
    expect(formatFieldValue(list, ['Human: ']).ok).toBe(false);
    expect(formatFieldValue(list, ['a\nb']).ok).toBe(false);
    expect(formatFieldValue(list, ['a', '']).ok).toBe(false);
    // What the control CAN represent still renders.
    expect(formatFieldValue(list, ['red', 'green'])).toEqual({ ok: true, value: 'red\ngreen' });
    expect(formatFieldValue(list, [])).toEqual({ ok: true, value: '' });
  });

  it('names every field whose stored value cannot be rendered', () => {
    expect(unrepresentableFields([text, num], { url: 'ok', maxTokens: 5 })).toEqual([]);
    expect(unrepresentableFields([text, num], { url: { a: 1 }, maxTokens: '${x}' })).toEqual([
      'url',
      'maxTokens',
    ]);
  });
});

describe('parseFieldInput', () => {
  const text: ConfigField = { name: 'url', kind: 'text', optional: false };
  const optText: ConfigField = { name: 'body', kind: 'text', optional: true };
  const num: ConfigField = { name: 'maxTokens', kind: 'number', optional: true };
  const bool: ConfigField = { name: 'emitMessages', kind: 'boolean', optional: true };
  const reqBool: ConfigField = { name: 'flag', kind: 'boolean', optional: false };
  const list: ConfigField = { name: 'cases', kind: 'stringList', optional: false };
  const json: ConfigField = { name: 'headers', kind: 'json', optional: true };
  const en: ConfigField = { name: 'mode', kind: 'enum', optional: true, enumOptions: ['a', 'b'] };

  it('a number-or-text bound saves a whole number as a number and a date as text (#1788)', () => {
    const [bound] = deriveConfigFields(z.object({ lower: partitionBoundSchema.optional() }))!;
    expect(bound).toMatchObject({ kind: 'number', orText: true });
    expect(parseFieldInput(bound!, '7')).toEqual({ ok: true, omit: false, value: 7 });
    expect(parseFieldInput(bound!, '2024-01-31')).toEqual({
      ok: true,
      omit: false,
      value: '2024-01-31',
    });
    expect(formatFieldValue(bound!, '2024-01-31')).toEqual({ ok: true, value: '2024-01-31' });
    expect(formatFieldValue(bound!, 7)).toEqual({ ok: true, value: '7' });
  });

  it('omits an OPTIONAL key left empty rather than writing an empty value', () => {
    // For a key that may be absent, empty means "not set". Writing `''` or `null`
    // instead would turn "the author left it alone" into an explicit value the
    // engine then has to interpret.
    for (const f of [optText, num, json, en]) {
      expect(parseFieldInput(f, '')).toEqual({ ok: true, omit: true });
    }
  });

  it('writes a REQUIRED text key empty rather than omitting it', () => {
    // Omitting is a one-way trap here. `file_write.content` is a bare
    // `z.string()` — no `.min(1)` — so `''` is a config the SERVER accepts and an
    // author can legitimately want. Omitting the key makes every apply fail with
    // "expected string, received undefined" until they invent content, on a node
    // they may only have opened to change the path.
    expect(parseFieldInput(text, '')).toEqual({ ok: true, omit: false, value: '' });
    expect(parseFieldInput(text, '   ')).toEqual({ ok: true, omit: false, value: '   ' });
    // A required LIST empty is the empty list, which is a valid array value.
    expect(parseFieldInput(list, '')).toEqual({ ok: true, omit: false, value: [] });
    // A required NUMBER has no empty value to write, so the schema reporting the
    // key as missing is the honest outcome — not a trap, because no input the
    // author could type would have satisfied it either.
    const reqNum: ConfigField = { name: 'n', kind: 'number', optional: false };
    expect(parseFieldInput(reqNum, '')).toEqual({ ok: true, omit: true });
  });

  it('parses each kind back out of its control', () => {
    expect(parseFieldInput(text, 'https://x')).toEqual({
      ok: true,
      omit: false,
      value: 'https://x',
    });
    expect(parseFieldInput(num, '512')).toEqual({ ok: true, omit: false, value: 512 });
    expect(parseFieldInput(num, '0.5')).toEqual({ ok: true, omit: false, value: 0.5 });
    expect(parseFieldInput(en, 'b')).toEqual({ ok: true, omit: false, value: 'b' });
    expect(parseFieldInput(list, 'a\n\n b \n')).toEqual({
      ok: true,
      omit: false,
      value: ['a', 'b'],
    });
    expect(parseFieldInput(json, '{"a":1}')).toEqual({ ok: true, omit: false, value: { a: 1 } });
  });

  it('preserves a text value verbatim, including whitespace an expression needs', () => {
    expect(parseFieldInput(text, '  ${params.url}  ')).toEqual({
      ok: true,
      omit: false,
      value: '  ${params.url}  ',
    });
  });

  it('distinguishes an unchecked OPTIONAL box from an explicit false', () => {
    // `catalog/lower.ts` reads `emitMessages` to decide whether to add the
    // messages transcript row, so absent and `false` must stay distinguishable:
    // an optional box that writes `false` would make every node explicit.
    expect(parseFieldInput(bool, false)).toEqual({ ok: true, omit: true });
    expect(parseFieldInput(bool, true)).toEqual({ ok: true, omit: false, value: true });
    expect(parseFieldInput(reqBool, false)).toEqual({ ok: true, omit: false, value: false });
  });

  it('reads a box defaulted ON as checked, and writes false only when it is unticked', () => {
    // #1686 review — `copy_files`' Include subfolders: unset, the copy recurses,
    // so the box must show ticked, and unticking it must write `false` rather
    // than omit the key back to the default.
    const onByDefault: ConfigField = {
      name: 'recursive',
      kind: 'boolean',
      optional: true,
      defaultText: 'true',
    };
    expect(seedFieldInputs([onByDefault], {})).toEqual({ recursive: true });
    expect(parseFieldInput(onByDefault, true)).toEqual({ ok: true, omit: true });
    expect(parseFieldInput(onByDefault, false)).toEqual({ ok: true, omit: false, value: false });
    expect(assembleConfig({}, [onByDefault], { recursive: false })).toMatchObject({
      ok: true,
      config: { recursive: false },
    });
    expect(assembleConfig({ recursive: true }, [onByDefault], { recursive: true })).toMatchObject({
      ok: true,
      config: { recursive: true },
    });
    expect(assembleConfig({ recursive: false }, [onByDefault], { recursive: true })).toMatchObject({
      ok: true,
      config: {},
    });
  });

  it('REFUSES an input it cannot parse instead of coercing it', () => {
    expect(parseFieldInput(num, 'abc').ok).toBe(false);
    expect(parseFieldInput(num, '1e').ok).toBe(false);
    expect(parseFieldInput(json, '{nope}').ok).toBe(false);
    expect(parseFieldInput(en, 'zzz').ok).toBe(false);
  });
});

describe('assembleConfig', () => {
  const fields: ConfigField[] = [
    { name: 'url', kind: 'text', optional: false },
    { name: 'body', kind: 'text', optional: true },
  ];

  it('preserves every config key the form does not own', () => {
    // The generalisation of the old `outputs` special case. `config.outputs` is
    // the F13 contract, written by `catalog/lower.ts` and absent from every
    // activity's `configSchema` — so no derived field owns it. Any other
    // undeclared key an API-authored or imported doc carries is preserved by the
    // same rule. Storing a `safeParse` OUTPUT here would drop them all silently:
    // a plain `z.object` STRIPS unknown keys (verified against zod 4.4.3).
    const result = assembleConfig(
      { url: 'old', outputs: [{ name: 'r', type: 'string' }], extra: 7 },
      fields,
      {
        url: 'new',
        body: '',
      },
    );

    expect(result).toEqual({
      ok: true,
      owned: { url: 'new' },
      config: { url: 'new', outputs: [{ name: 'r', type: 'string' }], extra: 7 },
    });
  });

  it('deletes a key the author cleared', () => {
    const result = assembleConfig({ url: 'u', body: 'gone' }, fields, { url: 'u', body: '' });
    expect(result).toEqual({ ok: true, owned: { url: 'u' }, config: { url: 'u' } });
  });

  it('KEEPS a stored value that was already empty when the panel opened', () => {
    // The difference between a clearing GESTURE and a control that was empty all
    // along. An explicit `false`, an empty array and an empty string are values an
    // author can have meant, and all three render as an empty control — so a
    // blanket delete would erase them on an apply that touched a different field.
    const mixed: ConfigField[] = [
      { name: 'url', kind: 'text', optional: false },
      { name: 'flag', kind: 'boolean', optional: true },
      { name: 'stop', kind: 'stringList', optional: true },
      { name: 'body', kind: 'text', optional: true },
    ];
    const original = { url: 'a', flag: false, stop: [], body: '' };

    // The author edits ONLY `url`; every other control is left as seeded.
    const result = assembleConfig(original, mixed, {
      url: 'b',
      flag: false,
      stop: '',
      body: '',
    });

    expect(result).toEqual({
      ok: true,
      owned: { url: 'b', flag: false, stop: [], body: '' },
      config: { url: 'b', flag: false, stop: [], body: '' },
    });
  });

  it('still deletes an optional key the author actually emptied', () => {
    // The other side of the same rule: `body` held text, and now the control is
    // empty, so this IS a clearing gesture and the key goes.
    const result = assembleConfig({ url: 'a', body: 'was here' }, fields, { url: 'a', body: '' });
    expect(result).toEqual({ ok: true, owned: { url: 'a' }, config: { url: 'a' } });
  });

  it('reports the first unparseable field by name and assembles nothing', () => {
    const withNum: ConfigField[] = [...fields, { name: 'n', kind: 'number', optional: true }];
    const result = assembleConfig({}, withNum, { url: 'u', body: '', n: 'abc' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/^n: /);
  });
});

describe('parseConfigText (#1088 item 1)', () => {
  it('reads empty text as an empty config rather than refusing it', () => {
    expect(parseConfigText('   ')).toEqual({ ok: true, config: {} });
  });

  it('refuses a JSON value that is not an object', () => {
    // A bare array parses as JSON and would spread into a config that silently
    // held numeric keys, so the shape check is separate from the parse.
    for (const text of ['[1,2]', '"str"', 'null', '7']) {
      const result = parseConfigText(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('must be a JSON object');
    }
  });

  it('says where a syntax error is, the same in every browser (#1396)', () => {
    const result = parseConfigText('{\n  "a": nope\n}');
    expect(result).toEqual({
      ok: false,
      message:
        "Invalid config JSON: line 2, column 8: 'nope' is not a JSON value (the words are true, false and null)",
    });
  });
});

describe('deriveFieldsWithCarried', () => {
  const KINDS = ['a', 'b'] as const;
  const SCHEMAS = {
    a: z.object({ shared: z.string(), onlyA: z.string().optional() }),
    b: z.object({ shared: z.string(), onlyB: z.number() }),
  };
  const schemaFor = (kind: (typeof KINDS)[number]) => SCHEMAS[kind];

  it('renders a sibling kind’s key only when the stored config actually holds it', () => {
    const none = deriveFieldsWithCarried(KINDS, schemaFor, 'a', { shared: 'x' });
    expect(none.carried).toEqual([]);
    expect(none.fields.map((f) => f.name)).toEqual(['shared', 'onlyA']);

    const carried = deriveFieldsWithCarried(KINDS, schemaFor, 'a', { shared: 'x', onlyB: 1 });
    expect(carried.carried).toEqual(['onlyB']);
    expect(carried.fields.map((f) => f.name)).toEqual(['shared', 'onlyA', 'onlyB']);
  });

  it('forces a carried field OPTIONAL, so blanking it drops the key', () => {
    // `onlyB` is REQUIRED on kind `b`. Carried onto `a` it must be optional, or
    // the clearing gesture `assembleConfig` honours would be unreachable and the
    // residue of a kind switch could only be removed through the JSON editor.
    const { fields } = deriveFieldsWithCarried(KINDS, schemaFor, 'a', { onlyB: 1 });
    expect(fields.find((f) => f.name === 'onlyB')?.optional).toBe(true);
  });

  it('never lists a key twice, and never carries the current kind’s own keys', () => {
    const { fields, carried } = deriveFieldsWithCarried(KINDS, schemaFor, 'b', {
      shared: 'x',
      onlyA: 'y',
    });
    expect(fields.map((f) => f.name)).toEqual(['shared', 'onlyB', 'onlyA']);
    expect(carried).toEqual(['onlyA']);
    expect(new Set(fields.map((f) => f.name)).size).toBe(fields.length);
  });

  it('contributes nothing for a kind whose schema is not object-rooted', () => {
    const loose = (kind: 'a' | 'weird') =>
      kind === 'a' ? SCHEMAS.a : (z.string() as unknown as z.ZodObject);
    const { fields } = deriveFieldsWithCarried(['a', 'weird'] as const, loose, 'a', { x: 1 });
    expect(fields.map((f) => f.name)).toEqual(['shared', 'onlyA']);
  });
});

describe('readConfigDraft', () => {
  const fields: ConfigField[] = [
    { name: 'url', kind: 'text', optional: false },
    { name: 'note', kind: 'text', optional: true },
  ];

  it('reads the FIELDS draft in field mode, preserving keys no field owns', () => {
    const result = readConfigDraft(
      false,
      { config: { url: 'old', extra: 1 }, jsonText: '{"url":"json"}', inputs: { url: 'typed' } },
      fields,
    );
    expect(result).toEqual({
      ok: true,
      // `extra` survives because `assembleConfig` starts from the original.
      config: { url: 'typed', extra: 1 },
      // `owned` is the declared subset — what a per-kind `refine` should judge.
      owned: { url: 'typed' },
    });
  });

  it('reads the JSON draft in JSON mode, and never the field inputs', () => {
    // The two drafts DISAGREE here on purpose: reading the wrong one is the
    // failure this helper exists to make impossible.
    const result = readConfigDraft(
      true,
      { config: { url: 'old' }, jsonText: '{"url":"json"}', inputs: { url: 'typed' } },
      fields,
    );
    expect(result).toEqual({ ok: true, config: { url: 'json' }, owned: { url: 'json' } });
  });

  it('reports the JSON parse failure in JSON mode and the field failure in field mode', () => {
    const bad = readConfigDraft(true, { config: {}, jsonText: '{oops', inputs: {} }, [
      { name: 'n', kind: 'number', optional: true },
    ]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toMatch(/^Invalid config JSON: /);

    const badField = readConfigDraft(false, { config: {}, jsonText: '{}', inputs: { n: 'abc' } }, [
      { name: 'n', kind: 'number', optional: true },
    ]);
    expect(badField.ok).toBe(false);
    if (!badField.ok) expect(badField.message).toMatch(/^n: /);
  });
});

/**
 * #1169 — M8 slice 1. An array of `.strict()` objects authors as a row list
 * rather than a JSON textarea (data-movement spec §13).
 */
describe('objectList (#1169)', () => {
  const rowSchema = z.object({ a: z.string(), b: z.enum(['x', 'y']) }).strict();

  describe('deriveConfigFields', () => {
    it("gives copy's mapping a row control, with one cell per declared column", () => {
      const mapping = field(fieldsOf('copy'), 'mapping');
      expect(mapping.kind).toBe('objectList');
      expect(mapping.elementFields?.map((f) => `${f.name}:${f.kind}`)).toEqual([
        'source:text',
        'sink:text',
        'type:enum',
        'onError:enum',
        'expression:text',
      ]);
    });

    it('keeps a cell the row control cannot type as JSON, rather than refusing the row', () => {
      const tools = field(fieldsOf('llm_call'), 'tools');
      expect(tools.kind).toBe('objectList');
      expect(tools.elementFields?.find((f) => f.name === 'parameters')?.kind).toBe('json');
    });

    /**
     * The gate that decides which fields upgrade. An OPEN element permits keys
     * the row control does not render, and a control that drops what it cannot
     * see is the silent loss this module exists to refuse.
     */
    it('refuses an element that is not strict, because a row cannot show what it does not declare', () => {
      const open = deriveConfigFields(z.object({ rows: z.array(z.object({ a: z.string() })) }));
      expect(field(open, 'rows').kind).toBe('json');
    });

    it('leaves an array of strings on its one-per-line control', () => {
      expect(field(fieldsOf('switch'), 'cases').kind).toBe('stringList');
      expect(field(fieldsOf('llm_call'), 'stop').kind).toBe('stringList');
    });

    it('is depth-1: a cell that would itself be a row list or a line list degrades the whole field', () => {
      const nested = deriveConfigFields(
        z.object({
          rows: z.array(z.object({ inner: z.array(rowSchema) }).strict()),
          lines: z.array(z.object({ inner: z.array(z.string()) }).strict()),
        }),
      );
      expect(field(nested, 'rows').kind).toBe('json');
      expect(field(nested, 'lines').kind).toBe('json');
    });

    it('degrades an element with no columns at all', () => {
      const empty = deriveConfigFields(z.object({ rows: z.array(z.object({}).strict()) }));
      expect(field(empty, 'rows').kind).toBe('json');
    });
  });

  describe('formatFieldValue', () => {
    const rows = field(deriveConfigFields(z.object({ rows: z.array(rowSchema) })), 'rows');

    it('seeds an ABSENT value as no rows, not as empty text', () => {
      expect(formatFieldValue(rows, undefined)).toEqual({ ok: true, value: [] });
    });

    it('renders each row through the same controls the top-level form uses', () => {
      expect(
        formatFieldValue(rows, [
          { a: 'one', b: 'x' },
          { a: 'two', b: 'y' },
        ]),
      ).toEqual({
        ok: true,
        value: [
          { a: 'one', b: 'x' },
          { a: 'two', b: 'y' },
        ],
      });
    });

    it('refuses a value that is not a list of rows', () => {
      expect(formatFieldValue(rows, 'nope').ok).toBe(false);
      expect(formatFieldValue(rows, [null]).ok).toBe(false);
      expect(formatFieldValue(rows, [['a', 'b']]).ok).toBe(false);
    });

    it('refuses a row carrying a column the schema does not declare', () => {
      // Rendering it would drop the key on the next apply — silently, and on an
      // apply the author believes touched a different row.
      expect(formatFieldValue(rows, [{ a: 'one', b: 'x', extra: 1 }]).ok).toBe(false);
    });

    /**
     * The cell-level counterpart of `assembleConfig`'s clearing-gesture rule,
     * and the reason it has to be a REFUSAL rather than a preservation: rows
     * carry no identity, so after a removal control row `i` is not stored row
     * `i`, and there is no stored row to compare a cell against.
     */
    it('refuses a row whose optional cell holds a value reading it back would DROP', () => {
      const withOptional = field(
        deriveConfigFields(
          z.object({
            rows: z.array(z.object({ a: z.string(), flag: z.boolean().optional() }).strict()),
          }),
        ),
        'rows',
      );
      // An optional cell that is empty is OMITTED from its row on read-back, so
      // an explicitly-stored `false` would vanish on an apply that touched a
      // different row entirely.
      expect(formatFieldValue(withOptional, [{ a: 'one', flag: false }]).ok).toBe(false);
      // Absent is fine — there is nothing to lose.
      expect(formatFieldValue(withOptional, [{ a: 'one' }]).ok).toBe(true);
      // And an optional STRING stored empty, which is the shape reachable today:
      // `copy.mapping`'s `expression` is `z.string().optional()` with no `.min()`.
      const withOptionalText = field(
        deriveConfigFields(
          z.object({
            rows: z.array(z.object({ a: z.string(), note: z.string().optional() }).strict()),
          }),
        ),
        'rows',
      );
      expect(formatFieldValue(withOptionalText, [{ a: 'one', note: '' }]).ok).toBe(false);
    });

    it('does NOT refuse a REQUIRED cell stored empty, which reads back verbatim', () => {
      // A required text cell writes `''` through rather than omitting it, so
      // nothing is lost and the row stays renderable.
      const required = field(
        deriveConfigFields(z.object({ rows: z.array(z.object({ a: z.string() }).strict()) })),
        'rows',
      );
      expect(formatFieldValue(required, [{ a: '' }])).toEqual({
        ok: true,
        value: [{ a: '' }],
      });
    });

    it("refuses a cell whose stored type disagrees with its column's control", () => {
      expect(formatFieldValue(rows, [{ a: 5, b: 'x' }]).ok).toBe(false);
      expect(formatFieldValue(rows, [{ a: 'one', b: 'not-an-option' }]).ok).toBe(false);
    });
  });

  describe('parseFieldInput', () => {
    const required = field(deriveConfigFields(z.object({ rows: z.array(rowSchema) })), 'rows');
    const optional = field(
      deriveConfigFields(z.object({ rows: z.array(rowSchema).optional() })),
      'rows',
    );
    const withOptionalCell = field(
      deriveConfigFields(
        z.object({ rows: z.array(z.object({ a: z.string().optional() }).strict()) }),
      ),
      'rows',
    );

    it('reads each row back out through its own columns', () => {
      expect(parseFieldInput(required, [{ a: 'one', b: 'y' }])).toEqual({
        ok: true,
        omit: false,
        value: [{ a: 'one', b: 'y' }],
      });
    });

    it('omits a cleared OPTIONAL cell from its row rather than writing an empty value', () => {
      expect(parseFieldInput(withOptionalCell, [{ a: '' }])).toEqual({
        ok: true,
        omit: false,
        value: [{}],
      });
    });

    it('names the row AND the column when a cell cannot be read', () => {
      const parsed = parseFieldInput(required, [
        { a: 'one', b: 'x' },
        { a: 'two', b: 'bogus' },
      ]);
      expect(parsed.ok).toBe(false);
      expect(parsed.ok === false && parsed.message).toMatch(/row 2.*b/);
    });

    it('writes an empty list for a REQUIRED field, and omits an OPTIONAL one', () => {
      // Same rule as `stringList`: a schema that requires the key would refuse
      // the omission with "expected array, received undefined", on a panel the
      // author may only have opened to change a different field.
      expect(parseFieldInput(required, [])).toEqual({ ok: true, omit: false, value: [] });
      expect(parseFieldInput(optional, [])).toEqual({ ok: true, omit: true });
    });

    it('refuses a row list handed to a field that is not a row list, rather than throwing', () => {
      const text = field(deriveConfigFields(z.object({ a: z.string() })), 'a');
      expect(parseFieldInput(text, [{ a: 'one' }] as never).ok).toBe(false);
    });
  });

  describe('the form stays available', () => {
    /**
     * The regression this slice's strictness gate exists to prevent. `history`
     * is typed `z.array(...)` but the save gate refuses any non-string value
     * (`engine/params.ts` — "history must be a whole-value ${...} expression"),
     * so in every valid doc it holds a STRING. Classified as a row list it
     * would be unrenderable, and one unrenderable field puts the WHOLE node in
     * the JSON editor — the blank box this ticket removes, on the app's
     * most-used activity.
     */
    it('for an llm_call whose history is the expression its own save gate requires', () => {
      expect(
        unrepresentableFields(fieldsOf('llm_call'), {
          model: 'claude-opus-5',
          prompt: 'hi',
          history: '${nodes.a.outputs.turns}',
        }),
      ).toEqual([]);
    });
  });

  describe('assembleConfig', () => {
    const fields = deriveConfigFields(
      z.object({ rows: z.array(rowSchema), mode: z.string() }),
    ) as ConfigField[];
    // OPTIONAL, deliberately: a required field writes `[]` outright and never
    // reaches the clearing-gesture branch, so a required one here would pass
    // whatever that branch did. `llm_call.tools` is the real optional case.
    const optionalFields = deriveConfigFields(
      z.object({ rows: z.array(rowSchema).optional(), mode: z.string() }),
    ) as ConfigField[];

    it('keeps a stored EMPTY list through an apply that touched a different field', () => {
      // An empty list renders as an empty control, so a plain delete would erase
      // a value the author meant, on an edit that never touched it — and an
      // identity compare calls two empty lists different every time.
      const assembled = assembleConfig({ rows: [], mode: 'append' }, optionalFields, {
        rows: [],
        mode: 'overwrite',
      });
      expect(assembled.ok && assembled.config).toEqual({ rows: [], mode: 'overwrite' });
    });

    it('DELETES a list the author actually cleared', () => {
      // The other half of the same rule: clearing every row of an optional field
      // is a real gesture, and must not be defeated by the preservation above.
      const assembled = assembleConfig(
        { rows: [{ a: 'one', b: 'x' }], mode: 'append' },
        optionalFields,
        {
          rows: [],
          mode: 'append',
        },
      );
      expect(assembled.ok && assembled.config).toEqual({ mode: 'append' });
    });

    it('stores an edited row and preserves every key no control owns', () => {
      const assembled = assembleConfig(
        { rows: [{ a: 'one', b: 'x' }], mode: 'append', outputs: [{ name: 'rows' }] },
        fields,
        { rows: [{ a: 'edited', b: 'y' }], mode: 'append' },
      );
      expect(assembled.ok && assembled.config).toEqual({
        rows: [{ a: 'edited', b: 'y' }],
        mode: 'append',
        outputs: [{ name: 'rows' }],
      });
    });
  });
});

/*
 * #1146 — the two-mode editor's TRANSITIONS, lifted out of `ConnectionForm` and
 * `DatasetForm` so the rule each page re-derived lives once.
 *
 * A synthetic kind set, because the case that matters most cannot be reached
 * through today's real schemas: every key two real kinds share has the same
 * control kind, so no real kind change makes a stored value unrenderable. `a`
 * and `b` reuse `n` with DIFFERENT types to reach it; `c` stands for a kind the
 * page forces into JSON (a dataset kind with no reader).
 */
type Kind = 'a' | 'b' | 'c';
const KIND_LIST: readonly Kind[] = ['a', 'b', 'c'];
const KIND_SCHEMA: Record<Kind, z.ZodType> = {
  a: z.object({ n: z.number().optional(), s: z.string().optional() }),
  b: z.object({ n: z.string().optional() }),
  c: z.looseObject({}),
};
const fieldsFor = (kind: Kind, config: Record<string, unknown>) =>
  deriveFieldsWithCarried(KIND_LIST, (k: Kind) => KIND_SCHEMA[k], kind, config);
const forcedJson = (kind: Kind) => kind === 'c';

function draft(over: Partial<ConfigDraft<Kind>> = {}): ConfigDraft<Kind> {
  const config = over.config ?? { n: 5 };
  return {
    kind: 'a',
    config,
    inputs: { n: '5', s: '' },
    jsonText: JSON.stringify(config, null, 2),
    jsonMode: false,
    ...over,
  };
}

describe('llm_call messages as rows (#852 item 3)', () => {
  const llm = fieldsOf('llm_call');
  const messages = field(llm, 'messages');
  const stored = [
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'Summarise ${nodes.fetch.outputs.body}\nin one line.' },
  ];

  it('gives messages a row control with a role select and a content box', () => {
    expect(messages.kind).toBe('objectList');
    expect(messages.optional).toBe(true);
    expect(messages.elementFields?.map((f) => `${f.name}:${f.kind}`)).toEqual([
      'role:enum',
      'content:text',
    ]);
    expect(messages.elementFields?.[0]?.enumOptions).toEqual(['system', 'user', 'assistant']);
  });

  /** The waiver is IDENTITY, not shape: a structural twin keeps the strictness gate. */
  it('refuses a lookalike conversation schema built separately', () => {
    const twin = deriveConfigFields(z.object({ turns: z.array(llmMessageSchema).min(1) }));
    expect(field(twin, 'turns').kind).toBe('json');
  });

  /**
   * Same element schema, opposite answer (#864 item 4): `history` must hold a
   * whole `${}` string at save, so it is authored as one line of expression
   * text rather than as rows or JSON.
   */
  it('authors history as expression text, the shape its save gate needs', () => {
    expect(field(llm, 'history')).toEqual({
      name: 'history',
      kind: 'text',
      optional: true,
      singleLine: true,
      authoredAsExpression: true,
      label: {
        title: 'History',
        description:
          "A whole ${} expression giving earlier turns, e.g. another step's messages output.",
        dynamic: true,
      },
    });
  });

  it('writes a history expression back as typed, never parsed as JSON', () => {
    expect(parseFieldInput(field(llm, 'history'), '${nodes.a.outputs.messages}')).toEqual({
      ok: true,
      omit: false,
      value: '${nodes.a.outputs.messages}',
    });
  });

  it('round-trips a stored conversation verbatim, multi-line content included', () => {
    const rendered = formatFieldValue(messages, stored);
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(parseFieldInput(messages, rendered.value)).toEqual({
      ok: true,
      omit: false,
      value: stored,
    });
  });

  /** The strictness gate is waived for this one schema, so the VALUE guard is the whole guard. */
  it('refuses a stored message carrying a key the rows would drop', () => {
    expect(
      unrepresentableFields(llm, {
        model: 'claude-opus-5',
        messages: [{ role: 'user', content: 'hi', name: 'alice' }],
      }),
    ).toEqual(['messages']);
  });

  it('omits the key when every row is removed, so a prompt-only node stays valid', () => {
    expect(parseFieldInput(messages, [])).toEqual({ ok: true, omit: true });
  });
});

describe('configEditorView (#1146)', () => {
  it('degrades only an unrenderable copy mapping to JSON', () => {
    const config = {
      writeBatchSize: 100,
      mapping: [{ source: 'id', sink: 'id', type: 'string', extra: 'kept' }],
    };
    const view = configEditorView(
      {
        kind: 'copy',
        config,
        inputs: {},
        jsonText: '{}',
        jsonMode: false,
      },
      (kind) => ({ fields: fieldsOf(kind), carried: [] }),
    );

    expect(view.jsonMode).toBe(false);
    expect(view.unrenderable).toEqual(['mapping']);
    expect(field(view.fields, 'mapping').kind).toBe('json');
    expect(field(view.fields, 'writeBatchSize').kind).toBe('number');
    expect(seedFieldInputs(fieldsOf('copy'), config).mapping).toBe(
      JSON.stringify(config.mapping, null, 2),
    );
    const saved = assembleConfig(config, view.fields, {
      ...seedFieldInputs(view.fields, config),
      writeBatchSize: '200',
    });
    expect(saved).toMatchObject({
      ok: true,
      config: { writeBatchSize: 200, mapping: config.mapping },
    });
  });

  it('derives whole-config JSON mode from operator choice and forced kinds only', () => {
    expect(configEditorView(draft(), fieldsFor, forcedJson).jsonMode).toBe(false);
    expect(configEditorView(draft({ jsonMode: true }), fieldsFor, forcedJson).jsonMode).toBe(true);
    expect(configEditorView(draft({ kind: 'c' }), fieldsFor, forcedJson).jsonMode).toBe(true);
    const unrenderable = configEditorView(draft({ kind: 'b' }), fieldsFor, forcedJson);
    expect(unrenderable.unrenderable).toEqual(['n']);
    expect(unrenderable.jsonMode).toBe(false);
    expect(field(unrenderable.fields, 'n').kind).toBe('json');
  });

  it('never forces JSON for a page that passes no forcing rule', () => {
    expect(configEditorView(draft({ kind: 'c' }), fieldsFor).jsonMode).toBe(false);
  });
});

describe('changeConfigKind (#1146)', () => {
  it('an ordinary switch rewrites NEITHER draft', () => {
    const before = draft({ config: { s: 'stored' }, inputs: { n: '7', s: 'typed' } });
    const { form, error } = changeConfigKind(before, 'b', fieldsFor, forcedJson);
    expect(error).toBeNull();
    expect(form.kind).toBe('b');
    expect(form.config).toBe(before.config);
    expect(form.jsonText).toBe(before.jsonText);
    // Anything typed wins over the re-seed, so nothing in progress is dropped.
    expect(form.inputs).toMatchObject({ n: '7', s: 'typed' });
  });

  it('a switch that FORCES JSON by kind commits the field draft first', () => {
    const { form, error } = changeConfigKind(
      draft({ inputs: { n: '9', s: 'typed' } }),
      'c',
      fieldsFor,
      forcedJson,
    );
    expect(error).toBeNull();
    expect(configEditorView(form, fieldsFor, forcedJson).jsonMode).toBe(true);
    expect(JSON.parse(form.jsonText)).toEqual({ n: 9, s: 'typed' });
  });

  it('a switch with an unrenderable value keeps the other fields available', () => {
    // `b` renders `n` as text, but its stored number falls back to a JSON field
    // without taking the whole form away.
    const { form, error } = changeConfigKind(
      draft({ inputs: { n: '5', s: 'typed' } }),
      'b',
      fieldsFor,
      forcedJson,
    );
    expect(error).toBeNull();
    const view = configEditorView(form, fieldsFor, forcedJson);
    expect(view.jsonMode).toBe(false);
    expect(field(view.fields, 'n').kind).toBe('json');
  });

  it('a forcing switch whose field draft will not read back still changes kind, and names the field', () => {
    const before = draft({ inputs: { n: 'not a number', s: '' } });
    const { form, error } = changeConfigKind(before, 'c', fieldsFor, forcedJson);
    expect(form.kind).toBe('c');
    expect(form.jsonText).toBe(before.jsonText);
    expect(error).toMatch(/^n: /);
  });

  it('in JSON mode the parsed text is the whole seed, and the text is left as typed', () => {
    const jsonText = '{"s": "from json"}';
    const { form, error } = changeConfigKind(
      draft({ jsonMode: true, jsonText, inputs: { n: '5', s: 'stale' } }),
      'b',
      fieldsFor,
      forcedJson,
    );
    expect(error).toBeNull();
    expect(form.config).toEqual({ s: 'from json' });
    expect(form.jsonText).toBe(jsonText);
    expect(form.inputs['s']).toBe('from json');
  });

  it('leaving a FORCED-JSON kind carries the textarea into the field form', () => {
    // JSON was on through the kind, not through the flag — `form.jsonMode` is
    // false here, and reading it instead of the derived mode would drop the edit.
    const { form } = changeConfigKind(
      draft({ kind: 'c', jsonText: '{"n": 3}' }),
      'a',
      fieldsFor,
      forcedJson,
    );
    expect(configEditorView(form, fieldsFor, forcedJson).jsonMode).toBe(false);
    expect(form.inputs['n']).toBe('3');
  });

  it('unparseable JSON pins the editor open and reports the parse failure', () => {
    const { form, error } = changeConfigKind(
      draft({ kind: 'c', jsonText: '{oops' }),
      'a',
      fieldsFor,
      forcedJson,
    );
    expect(form.kind).toBe('a');
    expect(form.jsonMode).toBe(true);
    expect(form.jsonText).toBe('{oops');
    expect(error).toMatch(/^Invalid config JSON/);
  });
});

describe('configToJson / configToFields (#1146)', () => {
  it('fields → JSON opens the textarea on what Save would write', () => {
    const before = draft({ inputs: { n: '4', s: 'x' } });
    const result = configToJson(before, fieldsFor(before.kind, before.config).fields);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.form.jsonMode).toBe(true);
    expect(result.form.config).toEqual({ n: 4, s: 'x' });
    expect(JSON.parse(result.form.jsonText)).toEqual({ n: 4, s: 'x' });
  });

  it('fields → JSON refuses a control that will not read back', () => {
    const before = draft({ inputs: { n: 'nope', s: '' } });
    const result = configToJson(before, fieldsFor(before.kind, before.config).fields);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^n: /) });
  });

  it('JSON → fields parses first, and re-seeds the controls', () => {
    const result = configToFields(draft({ jsonMode: true, jsonText: '{"n": 8}' }), fieldsFor);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.form.jsonMode).toBe(false);
    expect(result.form.config).toEqual({ n: 8 });
    expect(result.form.inputs['n']).toBe('8');
  });

  it('JSON → fields refuses bad JSON and falls back an unrenderable field to JSON', () => {
    expect(configToFields(draft({ jsonMode: true, jsonText: '[' }), fieldsFor)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Invalid config JSON/),
    });
    const result = configToFields(
      draft({ kind: 'b', jsonMode: true, jsonText: '{"n": 1}' }),
      fieldsFor,
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.form.inputs['n']).toBe('1');
  });
});

describe('keyValue (#852 item 2)', () => {
  const headers = field(fieldsOf('http_request'), 'headers');
  const secretHeaders = field(fieldsOf('http_request'), 'secretHeaders');
  const required: ConfigField = { ...headers, optional: false };

  it('derives a string-keyed record of strings, or of secret markers, as rows', () => {
    const fields = deriveConfigFields(
      z.object({
        text: z.record(z.string(), z.string()),
        minKey: z.record(z.string().min(1), z.string()),
        secret: z.record(z.string(), SecretRefSchema),
      }),
    );
    expect(field(fields, 'text')).toMatchObject({ kind: 'keyValue', recordValue: 'text' });
    expect(field(fields, 'minKey')).toMatchObject({ kind: 'keyValue', recordValue: 'text' });
    expect(field(fields, 'secret')).toMatchObject({ kind: 'keyValue', recordValue: 'secret' });
  });

  it('leaves every other record as JSON — the value or key is not a row cell', () => {
    const fields = deriveConfigFields(
      z.object({
        unknownValue: z.record(z.string(), z.unknown()),
        numberValue: z.record(z.string(), z.number()),
        enumKey: z.record(z.enum(['a', 'b']), z.string()),
        partial: z.partialRecord(z.enum(['a', 'b']), z.string()),
        // A COPY of the marker schema is not the marker: identity fails, and
        // failing safe means JSON, never a secret row that writes the wrong shape.
        lookalike: z.record(z.string(), SecretRefSchema.describe('x')),
      }),
    );
    for (const name of ['unknownValue', 'numberValue', 'enumKey', 'partial', 'lookalike']) {
      expect(field(fields, name).kind).toBe('json');
    }
    // The real catalog's non-string record stays JSON too.
    const dataset = deriveConfigFields(datasetConfigSchema('query'));
    expect(field(dataset, 'parameters').kind).toBe('json');
  });

  it('gives a connection kind rows for its headers and env, from the same derivation', () => {
    expect(field(deriveConfigFields(connectionConfigSchema('http')), 'headers').kind).toBe(
      'keyValue',
    );
    expect(field(deriveConfigFields(connectionConfigSchema('agent_cli')), 'env').kind).toBe(
      'keyValue',
    );
  });

  it('keeps a record inside a row element a JSON cell, not a nested row list', () => {
    const fields = deriveConfigFields(
      z.object({
        rows: z.array(
          z.object({ name: z.string(), tags: z.record(z.string(), z.string()) }).strict(),
        ),
      }),
    );
    const rows = field(fields, 'rows');
    expect(rows.kind).toBe('objectList');
    expect(field([...(rows.elementFields ?? [])], 'tags').kind).toBe('json');
  });

  it('holds the key and secret-name cells to a literal, and only the text value to an expression', () => {
    const cells = (f: ConfigField) =>
      (f.elementFields ?? []).map((c) => ({ name: c.name, literal: c.literal === true }));
    expect(cells(headers)).toEqual([
      { name: 'key', literal: true },
      { name: 'value', literal: false },
    ]);
    expect(cells(secretHeaders)).toEqual([
      { name: 'key', literal: true },
      { name: 'secret name', literal: true },
    ]);
  });

  it('renders a stored record as rows in its own order, empty values included', () => {
    expect(formatFieldValue(headers, { 'X-B': '2', 'X-A': '' })).toEqual({
      ok: true,
      value: [
        { key: 'X-B', value: '2' },
        { key: 'X-A', value: '' },
      ],
    });
    expect(formatFieldValue(secretHeaders, { Authorization: { $secret: 'api-token' } })).toEqual({
      ok: true,
      value: [{ key: 'Authorization', 'secret name': 'api-token' }],
    });
    // A `${}` in a secret name is rendered as stored: the save gate's badge
    // explains that refusal in its own words.
    expect(formatFieldValue(secretHeaders, { A: { $secret: '${params.x}' } }).ok).toBe(true);
  });

  it('refuses a stored record its rows cannot carry, so the node falls back to JSON', () => {
    for (const bad of [[], 'x', null, { A: 1 }, { '': 'x' }]) {
      expect(formatFieldValue(headers, bad).ok, JSON.stringify(bad)).toBe(false);
    }
    // A malformed marker must stay VISIBLE in JSON, never be repaired by a row.
    for (const bad of [
      { A: { $secret: 1 } },
      { A: { $secret: 'x', y: 1 } },
      { A: 'plain' },
      { A: { $secret: '' } },
    ]) {
      expect(formatFieldValue(secretHeaders, bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('reads rows back as a record, and a secret row as exactly the strict marker', () => {
    expect(
      parseFieldInput(headers, [
        { key: 'X-A', value: '${params.a}' },
        { key: 'X-B', value: '' },
      ]),
    ).toEqual({ ok: true, omit: false, value: { 'X-A': '${params.a}', 'X-B': '' } });

    const parsed = parseFieldInput(secretHeaders, [{ key: 'Authorization', 'secret name': 'tok' }]);
    expect(parsed).toEqual({ ok: true, omit: false, value: { Authorization: { $secret: 'tok' } } });
    const marker = (parsed as { value: Record<string, unknown> }).value.Authorization;
    expect(SecretRefSchema.safeParse(marker).success).toBe(true);
  });

  it('places the probed row in a flyout candidate even while it has no key, or a taken one', () => {
    // Dropping the probed row would hand the validator a candidate WITHOUT the
    // cell under test — nothing to refuse, so every reference would be offered.
    expect(
      placeRowCandidate(headers, [{ key: 'X-A', value: '1' }, { key: '' }], 1, 'value', '${x}'),
    ).toEqual({ 'X-A': '1', '': '${x}' });
    // A draft row with no key that is NOT being probed is left out.
    expect(
      placeRowCandidate(headers, [{ key: '', value: 'draft' }, { key: 'X-B' }], 1, 'value', 'v'),
    ).toEqual({ 'X-B': 'v' });
    // The probed row wins a duplicate key, wherever it sits.
    expect(
      placeRowCandidate(
        headers,
        [
          { key: 'X-A', value: '1' },
          { key: 'X-A', value: '2' },
        ],
        1,
        'value',
        '${x}',
      ),
    ).toEqual({ 'X-A': '${x}' });
    // A row list's candidate is still its parsed rows.
    const rows = field(fieldsOf('copy'), 'mapping');
    expect(placeRowCandidate(rows, [{}], 0, 'expression', '${x}')).toEqual([
      { sink: '', expression: '${x}' },
    ]);
  });

  it('keeps a __proto__ key an own key rather than setting the prototype', () => {
    const parsed = parseFieldInput(headers, [{ key: '__proto__', value: 'x' }]);
    const value = (parsed as { value: Record<string, unknown> }).value;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(value, '__proto__')).toBe(true);
  });

  it('refuses a row with no key, a duplicate key, or no secret name', () => {
    expect(parseFieldInput(headers, [{ key: '', value: 'x' }])).toMatchObject({ ok: false });
    expect(parseFieldInput(headers, [{ value: 'x' }])).toMatchObject({ ok: false });
    // A duplicate would silently overwrite the first row's value.
    expect(
      parseFieldInput(headers, [
        { key: 'X-A', value: '1' },
        { key: 'X-A', value: '2' },
      ]),
    ).toMatchObject({ ok: false, message: expect.stringContaining("duplicate key 'X-A'") });
    expect(parseFieldInput(secretHeaders, [{ key: 'A', 'secret name': '' }])).toMatchObject({
      ok: false,
    });
  });

  it('reads no rows as not set when optional, and as an empty record when required', () => {
    expect(parseFieldInput(headers, [])).toEqual({ ok: true, omit: true });
    expect(parseFieldInput(required, [])).toEqual({ ok: true, omit: false, value: {} });
  });

  it('keeps a stored empty record through an apply that touched another field', () => {
    const fields = fieldsOf('http_request');
    const original = { url: 'https://a.test', headers: {} };
    const result = assembleConfig(original, fields, {
      url: 'https://b.test',
      headers: [],
    });
    expect(result).toMatchObject({ ok: true, config: { url: 'https://b.test', headers: {} } });
  });

  it('deletes the key when the author removes every row', () => {
    const fields = fieldsOf('http_request');
    const result = assembleConfig({ url: 'https://a.test', headers: { 'X-A': '1' } }, fields, {
      url: 'https://a.test',
      headers: [],
    });
    expect(result.ok).toBe(true);
    expect(result.ok && 'headers' in result.config).toBe(false);
  });
});

describe('singleLine presentation hint (#852 item 4)', () => {
  const flagged = (fields: ConfigField[] | null): string[] =>
    (fields ?? []).filter((f) => f.singleLine).map((f) => f.name);

  it('marks the tagged short strings of a catalogued activity, and only those', () => {
    expect(flagged(fieldsOf('http_request'))).toEqual(['url', 'method']);
    expect(flagged(fieldsOf('llm_call'))).toEqual(['model', 'history']);
    expect(flagged(fieldsOf('file_write'))).toEqual(['path']);
    expect(field(fieldsOf('agent_task'), 'task').singleLine).toBeUndefined();
  });

  it('marks tagged connection and dataset fields, through `.extend` and a factory', () => {
    expect(flagged(deriveConfigFields(connectionConfigSchema('anthropic_api')))).toEqual([
      'baseUrl',
      'model',
      'anthropicVersion',
    ]);
    expect(flagged(deriveConfigFields(datasetConfigSchema('delimited')))).toEqual(
      expect.arrayContaining(['path', 'delimiter', 'quote', 'escape', 'nullValue', 'dateFormat']),
    );
  });

  it('reads the tag through an optional/default wrapper and past a refine clone', () => {
    const fields = deriveConfigFields(
      z.object({
        wrapped: singleLine(z.string()).optional(),
        defaulted: singleLine(z.string()).default('x'),
        refined: singleLine(z.string()).refine((v) => v !== 'no'),
        untagged: z.string(),
      }),
    );
    expect(flagged(fields)).toEqual(['wrapped', 'defaulted', 'refined']);
  });

  it('ignores the tag on anything that is not a text control', () => {
    const fields = deriveConfigFields(
      z.object({ count: singleLine(z.number()), list: singleLine(z.array(z.string())) }),
    );
    expect(flagged(fields)).toEqual([]);
  });

  it('marks row cells: copy mapping columns, and a key/value row’s literal cells', () => {
    const mapping = field(fieldsOf('copy'), 'mapping');
    expect(flagged(mapping.elementFields as ConfigField[])).toEqual(['source', 'sink']);
    const secretHeaders = field(fieldsOf('http_request'), 'secretHeaders');
    expect(flagged(secretHeaders.elementFields as ConfigField[])).toEqual(['key', 'secret name']);
    const headers = field(fieldsOf('http_request'), 'headers');
    expect(flagged(headers.elementFields as ConfigField[])).toEqual(['key']);
  });

  it('is invisible to z.toJSONSchema, which reads only the global registry', () => {
    const json = JSON.stringify(z.toJSONSchema(z.object({ a: singleLine(z.string()) })));
    expect(json).not.toContain('singleLine');
  });
});

describe('outputSchema as rows (#852 item 3)', () => {
  const llm = fieldsOf('llm_call');
  const schemaField = field(llm, 'outputSchema');
  const cell = (row: Record<string, string | boolean>) => ({
    name: '',
    type: '',
    required: false,
    description: '',
    constraints: '',
    ...row,
  });
  /** Every stored value must render, then read back to itself. */
  const roundTrip = (value: unknown) => {
    const rendered = formatFieldValue(schemaField, value);
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return undefined;
    return parseFieldInput(schemaField, rendered.value);
  };

  it('gives outputSchema a row per property, on both activities that declare one', () => {
    for (const type of ['llm_call', 'agent_task']) {
      const f = field(fieldsOf(type), 'outputSchema');
      expect(f.kind).toBe('outputSchema');
      expect(f.optional).toBe(true);
      expect(f.elementFields?.map((c) => `${c.name}:${c.kind}`)).toEqual([
        'name:text',
        'type:enum',
        'required:boolean',
        'description:text',
        'constraints:json',
      ]);
    }
    expect(schemaField.elementFields?.[1]?.enumOptions).toEqual([
      'string',
      'number',
      'integer',
      'boolean',
      'object',
      'array',
    ]);
  });

  /** No cell takes the expression flyout: a property name and its doc string are not substituted. */
  it('marks every text cell literal', () => {
    const texts = schemaField.elementFields?.filter((c) => c.kind === 'text') ?? [];
    expect(texts.map((c) => c.literal)).toEqual([true, true]);
  });

  it('recognises the schema by IDENTITY, so a structural twin stays JSON', () => {
    const twin = deriveConfigFields(
      z.object({ s: llmOutputSchemaSchema.describe('a twin'), t: llmOutputSchemaSchema }),
    );
    expect(field(twin, 's').kind).toBe('json');
    expect(field(twin, 't').kind).toBe('outputSchema');
  });

  it('round-trips every catalogued recipe schema verbatim, enum included', () => {
    const schemas = LLM_RECIPES.map((r) => r.config.outputSchema).filter((s) => s !== undefined);
    expect(schemas.length).toBeGreaterThan(0);
    for (const stored of schemas) {
      expect(roundTrip(stored)).toEqual({ ok: true, omit: false, value: stored });
    }
  });

  it('renders a property row with its remaining keywords as constraints JSON', () => {
    const rendered = formatFieldValue(schemaField, {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, description: 'Labels.' },
        ok: { type: 'boolean' },
      },
      required: ['ok'],
    });
    expect(rendered).toEqual({
      ok: true,
      value: [
        cell({
          name: 'tags',
          type: 'array',
          description: 'Labels.',
          constraints: JSON.stringify({ items: { type: 'string' } }, null, 2),
        }),
        cell({ name: 'ok', type: 'boolean', required: true }),
      ],
    });
  });

  // #594: an ABSENT `required` list means EVERY property is required. Reading it
  // as "none ticked" would flip them all to optional on the next apply.
  it('ticks every row when the stored schema has no required list', () => {
    const rendered = formatFieldValue(schemaField, {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
    });
    expect(rendered.ok && rendered.value).toEqual([
      cell({ name: 'a', type: 'string', required: true }),
      cell({ name: 'b', type: 'number', required: true }),
    ]);
  });

  it('writes an explicit empty required list when no row is ticked — absent would mean all', () => {
    expect(parseFieldInput(schemaField, [cell({ name: 'a', type: 'string' })])).toEqual({
      ok: true,
      omit: false,
      value: {
        type: 'object',
        properties: { a: { type: 'string' } },
        required: [],
        additionalProperties: false,
      },
    });
  });

  it('writes rows in row order, with required in row order too', () => {
    const parsed = parseFieldInput(schemaField, [
      cell({ name: 'z', type: 'integer', required: true, description: 'Last.' }),
      cell({ name: 'a', type: 'string', constraints: '{"enum": ["x", "y"]}' }),
      cell({ name: 'm', type: 'boolean', required: true }),
    ]);
    expect(parsed).toEqual({
      ok: true,
      omit: false,
      value: {
        type: 'object',
        properties: {
          z: { type: 'integer', description: 'Last.' },
          a: { type: 'string', enum: ['x', 'y'] },
          m: { type: 'boolean' },
        },
        required: ['z', 'm'],
        additionalProperties: false,
      },
    });
    if (parsed.ok && !parsed.omit) {
      expect(Object.keys((parsed.value as { properties: object }).properties)).toEqual([
        'z',
        'a',
        'm',
      ]);
    }
  });

  // Zod's record parser skips a `__proto__` key, so the saved schema would lose
  // the row silently. Refused here, where the author can still rename it.
  it('refuses a __proto__ property name, which the save would drop', () => {
    expect(parseFieldInput(schemaField, [cell({ name: '__proto__', type: 'string' })])).toEqual({
      ok: false,
      message: "row 1 name: '__proto__' is reserved",
    });
  });

  it('answers a flyout candidate with a schema, not a row list', () => {
    const rows = [cell({ name: 'a', type: 'string' })];
    expect(placeRowCandidate(schemaField, rows, 0, 'description', 'The a.')).toEqual({
      type: 'object',
      properties: { a: { type: 'string', description: 'The a.' } },
      required: [],
      additionalProperties: false,
    });
  });

  // The untouched rule is written for every kind. A record control rebuilds its
  // object on every read, so identity is what proves the stored one was kept.
  it('keeps an untouched field of another kind as the stored object itself', () => {
    const http = fieldsOf('http_request');
    const headers = { 'X-A': '1' };
    const original = { url: 'https://x', headers };
    const result = assembleConfig(original, http, {
      ...seedFieldInputs(http, original),
      url: 'https://y',
    });
    expect(result.ok && result.config.headers).toBe(headers);
  });

  it.each([
    ['an empty name', [cell({ type: 'string' })], /row 1 name: required/],
    [
      'a duplicate name',
      [cell({ name: 'a', type: 'string' }), cell({ name: 'a', type: 'number' })],
      /row 2: duplicate property 'a'/,
    ],
    ['a missing type', [cell({ name: 'a' })], /row 1 type: required/],
    [
      'a name no reference can reach',
      [cell({ name: 'my name', type: 'string' })],
      /row 1 name: .*not addressable/,
    ],
    [
      'constraints that are not JSON',
      [cell({ name: 'a', type: 'string', constraints: '{x' })],
      /row 1 constraints: .*JSON/,
    ],
    [
      'constraints that are not an object',
      [cell({ name: 'a', type: 'string', constraints: '[1]' })],
      /row 1 constraints: .*object/,
    ],
    [
      'constraints that restate a column',
      [cell({ name: 'a', type: 'string', constraints: '{"type": "number"}' })],
      /row 1 constraints: .*'type'/,
    ],
  ])('refuses %s, naming the row', (_label, rows, message) => {
    expect(parseFieldInput(schemaField, rows)).toEqual({
      ok: false,
      message: expect.stringMatching(message),
    });
  });

  it('omits the key when every row is removed', () => {
    expect(parseFieldInput(schemaField, [])).toEqual({ ok: true, omit: true });
  });

  it.each([
    [
      'a root description',
      { type: 'object', properties: { a: { type: 'string' } }, description: 'd' },
    ],
    ['a root title', { type: 'object', properties: { a: { type: 'string' } }, title: 't' }],
    [
      'an open object',
      { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true },
    ],
    [
      'a required name nothing declares',
      { type: 'object', properties: { a: { type: 'string' } }, required: ['b'] },
    ],
    [
      'a duplicated required name',
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] },
    ],
    ['a property type outside the subset', { type: 'object', properties: { a: { type: 'null' } } }],
    [
      'an empty stored description',
      { type: 'object', properties: { a: { type: 'string', description: '' } } },
    ],
    ['an empty property name', { type: 'object', properties: { '': { type: 'string' } } }],
    ['a non-object root', { type: 'array', properties: {} }],
    ['a non-object value', 'nope'],
  ])('refuses to render %s, so the node opens in JSON rather than losing it', (_label, value) => {
    expect(formatFieldValue(schemaField, value).ok).toBe(false);
  });

  it('keeps an UNTOUCHED schema byte-for-byte, even where an edit would normalise it', () => {
    // No `required` (all required) and no `additionalProperties`: an edit writes
    // both explicitly, but an apply that only changed `system` must not.
    const outputSchema = { type: 'object', properties: { a: { type: 'string' } } };
    const original = { outputMode: 'structured', system: 'old', outputSchema };
    const inputs = seedFieldInputs(llm, original);
    const result = assembleConfig(original, llm, { ...inputs, system: 'new' });
    expect(result.ok && result.config.outputSchema).toBe(outputSchema);
  });

  it('writes the canonical form once a row is edited', () => {
    const original = {
      outputMode: 'structured',
      outputSchema: { type: 'object', properties: { a: { type: 'string' } } },
    };
    const inputs = seedFieldInputs(llm, original);
    const rows = inputs.outputSchema as readonly Record<string, string | boolean>[];
    const result = assembleConfig(original, llm, {
      ...inputs,
      outputSchema: [{ ...rows[0]!, description: 'The a.' }],
    });
    expect(result.ok && result.config.outputSchema).toEqual({
      type: 'object',
      properties: { a: { type: 'string', description: 'The a.' } },
      required: ['a'],
      additionalProperties: false,
    });
  });
});

describe('schemaPrecheckCandidate (#864 item 4)', () => {
  const llm = fieldsOf('llm_call');
  const base = { model: 'claude-opus-5', prompt: 'hi' };

  it('leaves an expression-authored field holding its expression to the save gate', () => {
    const history = '${nodes.a.outputs.messages}';
    expect(schemaPrecheckCandidate({ ...base, history }, llm)).toEqual(base);
  });

  it('still hands the schema a non-string value, which it can judge', () => {
    const history = [{ role: 'user', content: 'x' }];
    expect(schemaPrecheckCandidate({ ...base, history }, llm)).toEqual({ ...base, history });
  });

  it('touches no other field, and no field when there is no form', () => {
    const config = { ...base, history: '${x}' };
    expect(schemaPrecheckCandidate(config, fieldsOf('http_request'))).toEqual(config);
    expect(schemaPrecheckCandidate(config, null)).toEqual(config);
  });

  it('lets the real llm_call schema accept a config holding a history expression', () => {
    const schema = getActivity('llm_call')!.configSchema;
    const config = { ...base, history: '${nodes.a.outputs.messages}' };
    expect(schema.safeParse(config).success).toBe(false);
    expect(schema.safeParse(schemaPrecheckCandidate(config, llm)).success).toBe(true);
  });
});

describe('row-list enum cells name each value (#1396)', () => {
  it('every enum cell of every catalogued row list has a display name per value', () => {
    const unnamed: string[] = [];
    for (const [type, entry] of catalog) {
      for (const f of deriveConfigFields(entry.configSchema) ?? []) {
        for (const cell of f.elementFields ?? []) {
          if (cell.kind !== 'enum') continue;
          for (const value of cell.enumOptions ?? []) {
            if (cell.label?.options?.[value] === undefined)
              unnamed.push(`${type}.${f.name}.${cell.name}.${value}`);
          }
        }
      }
    }
    expect(unnamed).toEqual([]);
  });

  it('names the message role, the output property type and the copy mapping cells', () => {
    const cell = (type: string, name: string, cellName: string) =>
      field(fieldsOf(type), name).elementFields?.find((c) => c.name === cellName)?.label?.options;
    expect(cell('llm_call', 'messages', 'role')).toMatchObject({ user: 'User', system: 'System' });
    expect(cell('llm_call', 'outputSchema', 'type')).toMatchObject({ integer: 'Integer' });
    expect(cell('copy', 'mapping', 'type')).toMatchObject({ timestamp: 'Timestamp' });
    expect(cell('copy', 'mapping', 'onError')).toEqual({
      fail: 'Fail the row',
      null: 'Write null',
    });
  });
});

describe('literalText presentation hint (#844 V6)', () => {
  it('marks a variable writer’s `variable` literal, and leaves its `value` open to ${}', () => {
    for (const type of ['set_variable', 'append_variable']) {
      expect(field(fieldsOf(type), 'variable').literal).toBe(true);
      expect(field(fieldsOf(type), 'variable').singleLine).toBe(true);
      expect(field(fieldsOf(type), 'value').literal).toBeUndefined();
    }
    expect(field(fieldsOf('http_request'), 'url').literal).toBeUndefined();
  });

  it('reads the tag through an optional wrapper and past a refine clone', () => {
    const fields = deriveConfigFields(
      z.object({
        wrapped: literalText(z.string()).optional(),
        refined: literalText(z.string()).min(1),
      }),
    );
    expect((fields ?? []).map((f) => [f.name, f.literal])).toEqual([
      ['wrapped', true],
      ['refined', true],
    ]);
  });
});

describe('deriveConfigFields — human labels (#1396)', () => {
  it('reads a title from the field or from its optional wrapper', () => {
    const fields = deriveConfigFields(
      z.object({
        inner: presented(z.string(), { title: 'Inner' }).optional(),
        outer: presented(z.number().optional(), { title: 'Outer', unit: 'ms' }),
        bare: z.string(),
      }),
    )!;
    expect(fields.map((field) => field.label)).toEqual([
      { title: 'Inner' },
      { title: 'Outer', unit: 'ms' },
      undefined,
    ]);
  });
});

describe('saveableConfigOf / payloadSignature (#1396)', () => {
  const schema = z.object({ path: z.string().optional() });
  const fieldsFor = () => ({ fields: deriveConfigFields(schema) ?? [], carried: [] });
  const draft = (over: Partial<ConfigDraft<'k'>> = {}): ConfigDraft<'k'> => ({
    kind: 'k',
    config: { path: 'a' },
    inputs: { path: 'b' },
    jsonText: '{"path":"c"}',
    jsonMode: false,
    ...over,
  });

  it('reads the fields draft when the fields are showing', () => {
    expect(saveableConfigOf(draft(), fieldsFor)).toEqual({ path: 'b' });
  });

  it('reads the JSON draft when the page forces JSON for the kind', () => {
    // The operator never asked for JSON, but this kind only shows as JSON, so
    // an edit there is what Save would write.
    expect(saveableConfigOf(draft(), fieldsFor, () => true)).toEqual({ path: 'c' });
  });

  it('keeps an unreadable draft as its raw text, so it never compares clean', () => {
    expect(saveableConfigOf(draft({ jsonMode: true, jsonText: '{"path":' }), fieldsFor)).toEqual({
      unreadable: '{"path":',
    });
  });

  it('is key-order blind, and still a string for a non-finite number', () => {
    expect(payloadSignature({ a: 1, b: 2 })).toBe(payloadSignature({ b: 2, a: 1 }));
    expect(payloadSignature([Number.NaN])).toBe('[null]');
  });
});

describe('changedConfigKeys (#1477)', () => {
  const schema = z.object({ path: z.string().optional(), n: z.number().optional() });
  const fieldsFor = () => ({ fields: deriveConfigFields(schema) ?? [], carried: [] });
  const seed: ConfigDraft<'k'> = {
    kind: 'k',
    config: { path: 'a', n: 1 },
    inputs: { path: 'a', n: '1' },
    jsonText: '{"path":"a","n":1}',
    jsonMode: false,
  };

  it('names the keys an edit changes, and none for a switch to JSON', () => {
    expect(changedConfigKeys({ ...seed, inputs: { path: 'b', n: '1' } }, seed, fieldsFor)).toEqual(
      new Set(['path']),
    );
    expect(changedConfigKeys({ ...seed, jsonMode: true }, seed, fieldsFor)).toEqual(new Set());
  });

  it('pins a half-typed field to its field, and half-typed JSON to nothing', () => {
    expect(changedConfigKeys({ ...seed, inputs: { path: 'a', n: '1x' } }, seed, fieldsFor)).toEqual(
      new Set(['n']),
    );
    expect(
      changedConfigKeys({ ...seed, jsonMode: true, jsonText: '{"path":' }, seed, fieldsFor),
    ).toBe('unreadable');
  });
});

describe('configDraftErrors / configKeyLabel (#1396)', () => {
  const fields: ConfigField[] = [
    { name: 'timeoutMs', kind: 'number', optional: true, label: { title: 'Timeout', unit: 'ms' } },
    { name: 'body', kind: 'json', optional: true },
    { name: 'path', kind: 'text', optional: false },
  ];

  it('reports EVERY control that will not read back, keyed by field', () => {
    expect(
      configDraftErrors(
        false,
        { jsonText: '', inputs: { timeoutMs: 'soon', body: '{', path: '' } },
        fields,
      ),
    ).toEqual({
      'config.timeoutMs': expect.any(String),
      'config.body': expect.any(String),
    });
  });

  it('in the JSON view, the textarea is the one field', () => {
    expect(configDraftErrors(true, { jsonText: 'nope', inputs: {} }, fields)).toEqual({
      config: expect.any(String),
    });
    expect(configDraftErrors(true, { jsonText: '{}', inputs: {} }, fields)).toEqual({});
  });

  it("names a key only when it is one of THIS view's fields", () => {
    expect(configKeyLabel('config.timeoutMs', false, fields)).toBe('Timeout (ms)');
    expect(configKeyLabel('config.path', false, fields)).toBe('path');
    expect(configKeyLabel('config.gone', false, fields)).toBeUndefined();
    expect(configKeyLabel('config', false, fields)).toBeUndefined();
    expect(configKeyLabel('config', true, fields)).toBe('Config (JSON)');
    expect(configKeyLabel('config.timeoutMs', true, fields)).toBeUndefined();
  });
});

describe('number fields carry the rule their schema states (#1396)', () => {
  const ruleOf = (schema: z.ZodType) =>
    deriveConfigFields(z.object({ n: schema }))?.[0]?.numberRule;

  it('reads integer-ness and bounds, normalising an exclusive bound on a whole number', () => {
    expect(ruleOf(z.number().int().positive().max(5))).toEqual({
      integer: true,
      min: { value: 1, inclusive: true },
      max: { value: 5, inclusive: true },
    });
    expect(ruleOf(z.number().int().negative())).toEqual({
      integer: true,
      max: { value: -1, inclusive: true },
    });
    expect(ruleOf(z.number().int().min(30))).toEqual({
      integer: true,
      min: { value: 30, inclusive: true },
    });
    expect(ruleOf(z.number().int().min(0.5).lt(4.5))).toEqual({
      integer: true,
      min: { value: 1, inclusive: true },
      max: { value: 4, inclusive: true },
    });
  });

  it('keeps an exclusive bound exclusive on a decimal, and drops the safe-integer sentinels', () => {
    expect(ruleOf(z.number().positive())).toEqual({
      integer: false,
      min: { value: 0, inclusive: false },
    });
    expect(ruleOf(z.number().min(0).max(1))).toEqual({
      integer: false,
      min: { value: 0, inclusive: true },
      max: { value: 1, inclusive: true },
    });
    expect(ruleOf(z.int())).toEqual({ integer: true });
    // Only an integer format brings the sentinels; a decimal's bound is the author's.
    expect(ruleOf(z.number().max(Number.MAX_SAFE_INTEGER))).toEqual({
      integer: false,
      max: { value: Number.MAX_SAFE_INTEGER, inclusive: true },
    });
    expect(ruleOf(z.number())).toEqual({ integer: false });
  });

  it('takes the tighter of two lower bounds', () => {
    expect(ruleOf(z.number().int().min(3).positive())).toEqual({
      integer: true,
      min: { value: 3, inclusive: true },
    });
    expect(ruleOf(z.number().int().min(-5).positive())).toEqual({
      integer: true,
      min: { value: 1, inclusive: true },
    });
    expect(ruleOf(z.number().min(0).positive().max(9).lt(9))).toEqual({
      integer: false,
      min: { value: 0, inclusive: false },
      max: { value: 9, inclusive: false },
    });
    expect(ruleOf(z.number().nonnegative().min(2))).toEqual({
      integer: false,
      min: { value: 2, inclusive: true },
    });
  });

  it('sees through optional, default and nullable wrappers', () => {
    const expected = { integer: true, min: { value: 1, inclusive: true } };
    expect(ruleOf(z.number().int().positive().optional())).toEqual(expected);
    expect(ruleOf(z.number().int().positive().default(1))).toEqual(expected);
    expect(ruleOf(z.number().int().positive().nullable())).toEqual(expected);
  });

  it('reaches a row cell, and a real kind: Postgres port', () => {
    const rows = deriveConfigFields(
      z.object({
        list: z.array(z.object({ k: z.string(), n: z.number().int().nonnegative() }).strict()),
      }),
    );
    expect(rows?.[0]?.elementFields?.find((c) => c.name === 'n')?.numberRule).toEqual({
      integer: true,
      min: { value: 0, inclusive: true },
    });
    const port = deriveConfigFields(connectionConfigSchema('postgres'))?.find(
      (f) => f.name === 'port',
    );
    expect(port?.numberRule).toEqual({
      integer: true,
      min: { value: 1, inclusive: true },
      max: { value: 65535, inclusive: true },
    });
  });

  it('only a number field carries one', () => {
    expect(deriveConfigFields(z.object({ s: z.string() }))?.[0]?.numberRule).toBeUndefined();
  });

  it('picks a keypad the rule can be typed on', () => {
    const at = (value: number, inclusive = true) => ({ value, inclusive });
    expect(numberKeypad({ integer: true, min: at(1) })).toBe('numeric');
    expect(numberKeypad({ integer: false, min: at(0, false) })).toBe('decimal');
    expect(numberKeypad({ integer: true, min: at(-1) })).toBe('text');
    expect(numberKeypad({ integer: true, max: at(5) })).toBe('text');
    expect(numberKeypad(undefined)).toBe('text');
  });

  it("a field carried from another kind does not state that kind's rule", () => {
    const { fields } = deriveFieldsWithCarried(
      ['a', 'b'] as const,
      (kind) =>
        kind === 'a' ? z.object({ x: z.string() }) : z.object({ n: z.number().int().positive() }),
      'a',
      { n: 0 },
    );
    expect(fields.find((f) => f.name === 'n')).toEqual({
      name: 'n',
      kind: 'number',
      optional: true,
    });
  });

  it('a real activity: llm_call Max tokens is a whole number of at least 1', () => {
    const schema = getActivity('llm_call')!.configSchema;
    const maxTokens = deriveConfigFields(schema)?.find((f) => f.name === 'maxTokens');
    expect(maxTokens?.numberRule).toEqual({ integer: true, min: { value: 1, inclusive: true } });
  });

  it('describes the rule in words', () => {
    const min = (value: number, inclusive = true) => ({ value, inclusive });
    expect(describeNumberRule({ integer: true, min: min(1), max: min(65535) })).toBe(
      'Whole number from 1 to 65535',
    );
    expect(describeNumberRule({ integer: true, min: min(1) })).toBe('Whole number, at least 1');
    expect(describeNumberRule({ integer: true, max: min(-1) })).toBe('Whole number, at most -1');
    expect(describeNumberRule({ integer: true })).toBe('Whole number');
    expect(describeNumberRule({ integer: false, min: min(0), max: min(1) })).toBe(
      'Number from 0 to 1',
    );
    expect(describeNumberRule({ integer: false, min: min(0, false) })).toBe(
      'Number greater than 0',
    );
    expect(describeNumberRule({ integer: false, max: min(2, false) })).toBe('Number less than 2');
    expect(describeNumberRule({ integer: false, min: min(0, false), max: min(1) })).toBe(
      'Number greater than 0, at most 1',
    );
    expect(describeNumberRule({ integer: false })).toBe('Number');
  });
});

describe('fieldSpan — the default-labelled empty choice is sized too (#1732)', () => {
  it('a short choice whose default label is long takes the whole width', () => {
    const field = {
      kind: 'enum' as const,
      enumOptions: ['truncate', 'fail'],
      label: { title: 'On error', options: { truncate: 'Truncate', fail: 'Fail the row' } },
    };
    expect(fieldSpan(field)).toBe('short');
    expect(fieldSpan({ ...field, defaultText: 'fail' })).toBe('long');
    expect(fieldSpan({ ...field, defaultText: 'gone' })).toBe('short');
  });
});

describe('a set of choices (#1600 OR41 C8a)', () => {
  const schema = z.object({
    fieldList: z.array(z.enum(['exists', 'size', 'childItems'])).min(1),
  });
  const field = deriveConfigFields(schema)![0]!;

  it('derives a checkbox set from an array of an enum', () => {
    expect(field.kind).toBe('enumSet');
    expect(field.enumOptions).toEqual(['exists', 'size', 'childItems']);
  });

  it('round-trips the ticks, written in the options’ order', () => {
    expect(formatFieldValue(field, ['size', 'exists'])).toEqual({
      ok: true,
      value: 'size\nexists',
    });
    expect(parseFieldInput(field, 'childItems\nexists')).toEqual({
      ok: true,
      omit: false,
      value: ['exists', 'childItems'],
    });
    // Nothing ticked is written as an empty list, which the schema then refuses.
    expect(parseFieldInput(field, '')).toEqual({ ok: true, omit: false, value: [] });
  });

  it('sends a value the boxes cannot show to JSON', () => {
    expect(formatFieldValue(field, ['size', 'size']).ok).toBe(false);
    expect(formatFieldValue(field, ['rowCount']).ok).toBe(false);
    expect(formatFieldValue(field, 'size').ok).toBe(false);
    expect(parseFieldInput(field, 'rowCount').ok).toBe(false);
  });
});

describe('#1600 C12b — a literal row cell', () => {
  it('is marked literal, so it gets no ƒx', () => {
    const returnKeys = deriveConfigFields(getActivity('set_variable')!.configSchema)!.find(
      (f) => f.name === 'returnValues',
    )!;
    const cells: readonly ConfigField[] = returnKeys.elementFields ?? [];
    expect(cells.find((c) => c.name === 'key')?.literal).toBe(true);
    expect(cells.find((c) => c.name === 'content')?.literal).toBeUndefined();
  });
});

// #1573 S3 — ADF's "Add dynamic content": a typed field the catalog declares
// dynamic holds `${}` text in place of its literal, and a literal-only one
// does not.
describe('dynamic content on typed fields (#1573 S3)', () => {
  const copyFields = deriveConfigFields(getActivity('copy')!.configSchema)!;
  const mode = copyFields.find((f) => f.name === 'mode')!;
  const outputMode = deriveConfigFields(getActivity('llm_call')!.configSchema)!.find(
    (f) => f.name === 'outputMode',
  )!;
  const batch = copyFields.find((f) => f.name === 'writeBatchSize')!;
  const skip = copyFields.find((f) => f.name === 'skipIncompatibleRows')!;

  it('reads the catalog declaration', () => {
    expect(dynamicState(mode)).toEqual({ dynamic: true });
    expect(dynamicState(outputMode)).toEqual({
      dynamic: false,
      reason: "It decides this step's outputs when the pipeline is saved.",
    });
    // A text field already takes `${}` through its picker: no toggle.
    const url = deriveConfigFields(getActivity('web')!.configSchema)!.find(
      (f) => f.name === 'url',
    )!;
    expect(dynamicState(url)).toBeNull();
  });

  it.each([
    ['an enum', mode, '${params.mode}'],
    ['a number', batch, '${add(1, 2)}'],
    ['a boolean', skip, '${params.skip}'],
  ] as const)('shows and reads back %s held as an expression', (_kind, field, text) => {
    expect(formatFieldValue(field, text)).toEqual({ ok: true, value: text });
    expect(parseFieldInput(field, text)).toEqual({ ok: true, omit: false, value: text });
    expect(unrepresentableFields([field], { [field.name]: text })).toEqual([]);
  });

  it('still reads a literal typed into a dynamic boolean as its value', () => {
    expect(parseFieldInput(skip, 'true')).toEqual({ ok: true, omit: false, value: true });
    expect(parseFieldInput(skip, 'yes')).toEqual({
      ok: false,
      message: 'must be true, false or a ${} expression',
    });
  });

  it('keeps a literal-only field to its literals', () => {
    expect(formatFieldValue(outputMode, '${params.m}').ok).toBe(false);
    expect(parseFieldInput(outputMode, '${params.m}').ok).toBe(false);
  });

  it('keeps an expression on a typed field away from the schema pre-check', () => {
    expect(
      schemaPrecheckCandidate({ mode: '${params.mode}', writeBatchSize: 5 }, copyFields),
    ).toEqual({ writeBatchSize: 5 });
    expect(schemaPrecheckCandidate({ mode: 'append' }, copyFields)).toEqual({ mode: 'append' });
  });
});

describe('a duration number field (#1816)', () => {
  const duration: ConfigField = {
    name: 'timeout',
    kind: 'number',
    optional: true,
    label: { title: 'Timeout', unit: DURATION_UNIT },
  };

  it('shows its stored seconds as D.HH:MM:SS', () => {
    expect(formatFieldValue(duration, 90_061)).toEqual({ ok: true, value: '1.01:01:01' });
    expect(formatFieldValue(duration, 7200)).toEqual({ ok: true, value: '02:00:00' });
  });

  it('reads D.HH:MM:SS or whole seconds back as seconds', () => {
    expect(parseFieldInput(duration, '1.01:01:01')).toEqual({
      ok: true,
      omit: false,
      value: 90_061,
    });
    expect(parseFieldInput(duration, '02:00:00')).toEqual({ ok: true, omit: false, value: 7200 });
    expect(parseFieldInput(duration, '45')).toEqual({ ok: true, omit: false, value: 45 });
    expect(parseFieldInput(duration, '')).toEqual({ ok: true, omit: true });
  });

  it('refuses what is neither, saying how to write it', () => {
    const parsed = parseFieldInput(duration, '12:00');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toMatch(/D\.HH:MM:SS/);
  });

  it('the Until Timeout and the Query time limit are duration fields', () => {
    const until = deriveConfigFields(ContainerSchema)?.find((f) => f.name === 'timeout');
    const query = deriveConfigFields(queryDatasetConfigSchema)?.find(
      (f) => f.name === 'queryTimeoutSeconds',
    );
    expect(until?.label?.unit).toBe(DURATION_UNIT);
    expect(query?.label?.unit).toBe(DURATION_UNIT);
  });
});
