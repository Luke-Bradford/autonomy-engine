import { z } from 'zod';

/**
 * How a config field should be PRESENTED by a form derived from its schema
 * (#852 item 4). Presentation only: nothing here is read by validation,
 * dispatch or the engine, and a schema with no entry is authored exactly as
 * before.
 *
 * `singleLine` marks a string that is an identifier, a path, a URL, a model
 * name or a short literal, so the form offers a one-line `<input>` rather than
 * the `<textarea>` a prompt or an expression needs. Nothing in a `z.string()`
 * distinguishes the two, and the alternative, a per-field-name list in the web
 * package, is the magic-string table deriving the form from the schema exists
 * to avoid.
 *
 * A dedicated registry rather than `.meta()`. `.meta()` writes into zod's
 * process-global registry, which is untyped and shared with every other reader
 * of metadata; this one is typed and holds only presentation facts.
 *
 * #1396 added the human half of a label: `title`, `description` and `unit`, so
 * a form says "Base URL" where it used to say `baseUrl`. The KEY is still what
 * the server's messages and advisories cite (`timeoutMs: …`), which is why a
 * form shows it beside a titled field rather than replacing it.
 */
export interface FieldPresentation {
  readonly singleLine?: true;
  /**
   * #864 item 4: the field is AUTHORED as `${}` expression text, and the
   * schema types only the value that text RESOLVES to at dispatch.
   * `llm_call.history` is the case: its save gate refuses anything but a
   * string, while this schema is the turn array the reference produces. So a
   * form offers expression text, and must not check that text against the
   * schema, which would refuse every value the save gate accepts.
   *
   * It says nothing about whole-value versus interpolation. That rule lives
   * in the save gate alone, which the expression flyout already probes.
   */
  readonly authoredAsExpression?: true;
  /**
   * #844 V6: the field's text is used VERBATIM and never substituted, so a form
   * must not offer the `${}` expression flyout on it. `set_variable`'s
   * `variable` is the case: it names the variable the determinism guard matches
   * literally, and the save gate refuses a `${` in it.
   *
   * Why a tag and not the flyout's usual no-false-offer probe (each candidate
   * run through the whole-doc validator, dropped if it adds an issue): the
   * probe only sees a NEW issue. On a freshly dropped writer the field is
   * blank, which the gate already refuses with the same message it gives a
   * `${}` — so every reference would count as adding nothing, and all of them
   * would be offered.
   */
  readonly literal?: true;
  /** #1396: the field's human name ("Base URL"), shown instead of its key. */
  readonly title?: string;
  /** #1396: one sentence saying what the field does, shown under the control. */
  readonly description?: string;
  /**
   * #1396: the unit the STORED value is in ("ms", "bytes"), shown after the
   * title. Presentation only: it never converts, so it must name what the key
   * actually holds.
   */
  readonly unit?: string;
  /**
   * #1396: an enum field's display name for each value ("Metadata only" for
   * `metadata`). The option's VALUE is still what is stored and what messages
   * cite; only the text of the choice changes. Build it with `optionTitles`, so
   * a value added to the enum without a name fails the typecheck.
   */
  readonly options?: Readonly<Record<string, string>>;
  /**
   * #1573 S3 — whether the field takes ADF's "Add dynamic content": `true` when
   * a `${}` may stand for its value, decided at dispatch, or `literalOnly` with
   * the reason it may not (it names something, decides which fields apply, or
   * is read when the pipeline is saved). The form's ƒx toggle and the save gate
   * (`activity-config-check.ts`) both read it, and every activity config field
   * declares one (`catalog/__tests__/dynamic-declarations.test.ts`).
   */
  readonly dynamic?: FieldDynamic;
}

/** #1573 S3 — a field's dynamic-content declaration: see `FieldPresentation.dynamic`. */
export type FieldDynamic = true | { readonly literalOnly: string };

/**
 * #1396 — the display name of every VALUE TYPE a picker offers: a parameter,
 * variable or output type, a structured-output property type, a copy mapping's
 * target type. One table, so "number" reads the same in every picker.
 *
 * Capitalised rather than reworded ("String", not "Text"): validation messages
 * and advisories cite the STORED value (`expected number, got string`), and a
 * picker that said "Text" would leave the reader translating between the two.
 * A number field's RANGE hint ("Whole number from 1 to 65535") is a sentence
 * about a constraint, not a type name, and says it in plain words on purpose.
 */
export const VALUE_TYPE_TITLES = {
  string: 'String',
  number: 'Number',
  integer: 'Integer',
  boolean: 'Boolean',
  json: 'JSON',
  secret: 'Secret',
  array: 'Array',
  object: 'Object',
  date: 'Date',
  timestamp: 'Timestamp',
  binary: 'Binary',
} as const;
export type ValueTypeName = keyof typeof VALUE_TYPE_TITLES;

/** The human-facing half of a field's presentation (#1396). */
/**
 * #1680, #1816 — the `unit` of a field shown as a timespan, `D.HH:MM:SS` (or whole
 * seconds), stored as seconds. It draws no suffix, because the value carries its
 * own units, and only names the field: "Timeout (duration)".
 */
export const DURATION_UNIT = 'duration';

export interface FieldLabel {
  readonly title: string;
  readonly description?: string;
  readonly unit?: string;
  readonly options?: Readonly<Record<string, string>>;
  readonly dynamic?: FieldDynamic;
}

export const fieldPresentation = z.registry<FieldPresentation>();

/** Add `fact` to `schema`'s entry, keeping any fact it already carries. */
function tag<T extends z.ZodType>(schema: T, fact: FieldPresentation): T {
  // `get` reads through a clone's parent, so this merges with an inherited
  // entry too, and the clone gets its own entry holding both facts.
  fieldPresentation.add(schema, { ...fieldPresentation.get(schema), ...fact });
  return schema;
}

/**
 * Tag a string schema as single-line and return the SAME instance, so identity
 * checks elsewhere keep working. A later `.min()`/`.refine()` clone still
 * reports the tag (zod's registry reads through a clone's parent), but an
 * `.optional()`/`.default()` wrapper does not, so a reader walks the wrappers.
 */
export function singleLine<T extends z.ZodType>(schema: T): T {
  return tag(schema, { singleLine: true });
}

/** Tag a schema as authored as `${}` expression text, returning the SAME instance. */
export function authoredAsExpression<T extends z.ZodType>(schema: T): T {
  return tag(schema, { authoredAsExpression: true });
}

/** Tag a string schema as literal (never substituted), returning the SAME instance. */
export function literalText<T extends z.ZodType>(schema: T): T {
  return tag(schema, { literal: true });
}

/**
 * Give a field a human title (and optionally a description and unit),
 * returning the SAME instance. Tag either the field or its `.optional()`
 * wrapper: a form reads every layer.
 */
export function presented<T extends z.ZodType>(schema: T, label: FieldLabel): T {
  return tag(schema, label);
}

/** `schema`'s own human label (not a wrapper's), if it has one. */
export function fieldLabelOf(schema: unknown): FieldLabel | undefined {
  const entry = presentationOf(schema);
  if (entry?.title === undefined) return undefined;
  return {
    title: entry.title,
    ...(entry.description !== undefined && { description: entry.description }),
    ...(entry.unit !== undefined && { unit: entry.unit }),
    ...(entry.options !== undefined && { options: entry.options }),
    ...(entry.dynamic !== undefined && { dynamic: entry.dynamic }),
  };
}

/**
 * #1573 S3 — a field's dynamic-content declaration, read the way the form reads
 * its label: from the outermost layer that carries one. `undefined` when the
 * field declares none, which the catalog's declaration test refuses.
 */
export function fieldDynamicOf(schema: unknown): FieldDynamic | undefined {
  return outermostLabel(schema)?.dynamic;
}

/**
 * #1573 S3 — the names of every field in `shape` with no dynamic-content
 * declaration, or whose literal-only reason is blank: what the catalog's
 * declaration test walks.
 */
export function undeclaredDynamicFields(shape: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(shape)
    .filter(([, field]) => {
      const dynamic = fieldDynamicOf(field);
      return dynamic === undefined || (dynamic !== true && !/\S/.test(dynamic.literalOnly));
    })
    .map(([name]) => name);
}

/** #1573 S3 — why a field may not hold a `${}`, or `undefined` when it may. */
export function literalOnlyReason(schema: unknown): string | undefined {
  const dynamic = fieldDynamicOf(schema);
  return typeof dynamic === 'object' ? dynamic.literalOnly : undefined;
}

/**
 * #1396 — a display name for every value of `schema`, checked at compile time:
 * leaving a value out is a type error, and so is naming one the enum does not
 * have in an inline object. A shared table naming MORE values (such as
 * `VALUE_TYPE_TITLES`) is accepted, so several enums can draw on one table.
 * The schema argument only carries the type.
 */
export function optionTitles<const V extends string>(
  _schema: z.ZodEnum<{ [K in V]: K }>,
  titles: { readonly [K in NoInfer<V>]: string },
): Readonly<Record<V, string>> {
  return titles;
}

/**
 * The values of an enum field, seen through every `.optional()`/`.default()`
 * wrapper, or `undefined` when the field is not a string enum. What the
 * "every enum value is named" gates walk.
 */
export function enumValuesOf(schema: unknown): readonly string[] | undefined {
  const core = coreSchema(schema);
  if (core?._zod.def.type !== 'enum') return undefined;
  const options = (core as { options?: unknown }).options;
  return Array.isArray(options) && options.every((o) => typeof o === 'string')
    ? (options as string[])
    : undefined;
}

/**
 * #1600 OR41 C9a — a boolean field's two values as a condition reads them
 * (`'true'`, `'false'`), seen through the same wrappers as {@link enumValuesOf},
 * or `undefined` when the field is not a boolean.
 */
export function booleanValuesOf(schema: unknown): readonly string[] | undefined {
  return coreSchema(schema)?._zod.def.type === 'boolean' ? ['true', 'false'] : undefined;
}

/**
 * #1600 OR41 C8a — the values of a set-of-choices field (an array of a string
 * enum, such as Get metadata's field list), seen through the same wrappers as
 * {@link enumValuesOf}, or `undefined` when the field is not one.
 */
export function enumSetValuesOf(schema: unknown): readonly string[] | undefined {
  const def = coreDef(schema);
  return def?.type === 'array' ? enumValuesOf(def.element) : undefined;
}

/**
 * #1396 — a top-level field's human label, from the field or the ONE wrapper
 * (`.optional()`, `.default()`) around it. The "every field is titled" gates on
 * each catalog share this read. The form itself (`configForm.ts`'s `unwrap`)
 * reads through every layer, so a title tagged two wrappers deep renders but
 * fails these gates: tag the field or its outermost wrapper.
 */
export function fieldLabelThrough(schema: unknown): FieldLabel | undefined {
  const inner =
    typeof schema === 'object' && schema !== null && '_zod' in schema
      ? (schema as { _zod: { def: { innerType?: unknown } } })._zod.def.innerType
      : undefined;
  return fieldLabelOf(schema) ?? fieldLabelOf(inner);
}

/** The first label on `schema` or a wrapper inside it, outermost first. */
function outermostLabel(schema: unknown): FieldLabel | undefined {
  let current: unknown = schema;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    const label = fieldLabelOf(current);
    if (label !== undefined) return label;
    current =
      typeof current === 'object' && current !== null && '_zod' in current
        ? (current as { _zod: { def: { innerType?: unknown } } })._zod.def.innerType
        : undefined;
  }
  return undefined;
}

/**
 * `field.value` for every enum value in `shape` that has no display name — the
 * "every enum value is named" gates on each catalog share this read. Names are
 * read the way the form reads them (`configForm.ts`'s `unwrap`): from the
 * outermost layer that carries a label. A name shared by two values counts as
 * missing on both.
 *
 * It walks INTO a field too: a row list's element (`messages[].role`), a
 * record's values (`outputSchema.properties.*.type`) and each union member,
 * because a row list renders every enum cell as a select of its own.
 */
export function unnamedEnumValues(shape: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(shape).flatMap(([name, field]) => unnamedIn(field, name, 0));
}

function unnamedIn(field: unknown, path: string, depth: number): string[] {
  // Bounded by the depth cap: a getter-recursive object would otherwise walk
  // forever. `lazy`, `pipe`, `intersection` and `tuple` are not walked; no
  // catalog config uses one today, so a value hidden inside one is not checked.
  if (depth > 8) return [];
  // #1600 OR41 C8a — a set of choices titled on the FIELD (where the form
  // reads its checkbox labels) is checked there; one titled on the enum inside
  // it is walked as before.
  const values =
    enumValuesOf(field) ??
    (outermostLabel(field)?.options === undefined ? undefined : enumSetValuesOf(field));
  if (values !== undefined) {
    const names = outermostLabel(field)?.options ?? {};
    return values
      .filter((v) => {
        const title = names[v];
        return (
          title === undefined ||
          !/\S/.test(title) ||
          values.some((other) => other !== v && names[other] === title)
        );
      })
      .map((v) => `${path}.${v}`);
  }
  const def = coreDef(field);
  switch (def?.type) {
    case 'object':
      return Object.entries((def.shape ?? {}) as Record<string, unknown>).flatMap(([key, cell]) =>
        unnamedIn(cell, `${path}.${key}`, depth + 1),
      );
    case 'array':
      return unnamedIn(def.element, `${path}[]`, depth + 1);
    case 'record':
      return unnamedIn(def.valueType, `${path}.*`, depth + 1);
    case 'union':
      return ((def.options ?? []) as unknown[]).flatMap((member) =>
        unnamedIn(member, path, depth + 1),
      );
    default:
      return [];
  }
}

interface CoreDef {
  type?: string;
  innerType?: unknown;
  shape?: unknown;
  element?: unknown;
  valueType?: unknown;
  options?: unknown;
}

/**
 * `schema` seen through every `.optional()`/`.default()`/`.nullable()` wrapper: the innermost
 * zod schema, or `undefined` when it is not one. The ONE unwrap walk the enum
 * reads and the label gates share (#1736).
 */
function coreSchema(schema: unknown): { _zod: { def: CoreDef } } | undefined {
  let current: unknown = schema;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== 'object' || current === null || !('_zod' in current)) return undefined;
    const zodded = current as { _zod: { def: CoreDef } };
    if (zodded._zod.def.innerType === undefined) return zodded;
    current = zodded._zod.def.innerType;
  }
  return undefined;
}
/** The def of {@link coreSchema}. */
function coreDef(schema: unknown): CoreDef | undefined {
  return coreSchema(schema)?._zod.def;
}

/** `schema`'s own presentation entry (not a wrapper's), if it has one. */
function presentationOf(schema: unknown): FieldPresentation | undefined {
  // Structural, not `instanceof`: a schema built by another copy of zod would
  // fail `instanceof` and silently lose its tag.
  if (typeof schema !== 'object' || schema === null || !('_zod' in schema)) return undefined;
  return fieldPresentation.get(schema as z.ZodType);
}

/** Whether `schema` itself (not a wrapper around it) is tagged single-line. */
export function isSingleLine(schema: unknown): boolean {
  return presentationOf(schema)?.singleLine === true;
}

/** Whether `schema` itself (not a wrapper around it) is authored as expression text. */
export function isAuthoredAsExpression(schema: unknown): boolean {
  return presentationOf(schema)?.authoredAsExpression === true;
}

/** Whether `schema` itself (not a wrapper around it) is tagged literal. */
export function isLiteralText(schema: unknown): boolean {
  return presentationOf(schema)?.literal === true;
}
