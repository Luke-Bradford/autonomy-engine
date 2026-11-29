import {
  catalog as activityCatalog,
  fieldDynamicOf,
  type ActivityCatalog,
} from '@autonomy-studio/shared';

/**
 * #1574 OR39 — which activity fields are DYNAMIC (may be set to a `${}`
 * expression), for each execution activity.
 *
 * #1573 S3 — read from the catalog's declaration (`presented({ dynamic })`),
 * the one the node form's ƒx toggle and the save gate read: a top-level field
 * declared `dynamic: true` whose value is text (a string or a choice). Typed
 * fields (numbers, booleans, lists, objects) declared dynamic are not in the
 * matrix yet: each needs a run value of its own type, not the string param
 * every cell runs with.
 */

interface Def {
  readonly type?: string;
  readonly innerType?: unknown;
  readonly in?: unknown;
  readonly shape?: Record<string, unknown>;
}

const defOf = (schema: unknown): Def | undefined =>
  (schema as { _zod?: { def?: Def } } | undefined)?._zod?.def;

/** Wrappers that change neither the value's type nor whether it is text. */
const WRAPPERS = new Set(['optional', 'default', 'prefault', 'nullable', 'readonly', 'catch']);

/** The schema under its wrappers. */
function unwrap(schema: unknown): { core: unknown } {
  let current = schema;
  for (let depth = 0; depth < 16; depth += 1) {
    const def = defOf(current);
    if (def === undefined) break;
    const next =
      def.type === 'pipe' ? def.in : WRAPPERS.has(def.type ?? '') ? def.innerType : undefined;
    if (next === undefined) break;
    current = next;
  }
  return { core: current };
}

/** The top-level fields of an activity's config schema. */
function fieldsOf(schema: unknown): Record<string, unknown> {
  const { core } = unwrap(schema);
  const def = defOf(core);
  return def?.type === 'object' && def.shape !== undefined ? def.shape : {};
}

/** `<activity>.<field>` for every text field declared `literal`-only or dynamic, sorted. */
function textFields(literalOnly: boolean, catalog: ActivityCatalog): string[] {
  const out: string[] = [];
  for (const entry of catalog.values()) {
    if (entry.kind !== 'execution') continue;
    for (const [field, schema] of Object.entries(fieldsOf(entry.configSchema))) {
      if (field === 'outputs') continue;
      const declared = fieldDynamicOf(schema);
      if (declared === undefined || (declared !== true) !== literalOnly) continue;
      const type = defOf(unwrap(schema).core)?.type;
      if (type === 'string' || type === 'enum') out.push(`${entry.type}.${field}`);
    }
  }
  return out.sort();
}

/** `<activity>.<field>` for every dynamic field, sorted. */
export function dynamicFields(catalog: ActivityCatalog = activityCatalog): string[] {
  return textFields(false, catalog);
}

/** `<activity>.<field>` for every text field the catalog declares literal-only, sorted. */
export function literalOnlyFields(catalog: ActivityCatalog = activityCatalog): string[] {
  return textFields(true, catalog);
}

/**
 * Literal-only text fields whose refusal the matrix pins, each with the words
 * the save gate refuses a `${}` in it with. Every key is declared literal-only
 * (`literalOnlyFields`, the matrix's guard), and each is a cell id.
 */
export const LITERAL_ONLY_CELLS: Readonly<Record<string, RegExp>> = {
  // It decides which other fields apply, so it cannot wait for run time.
  'copy_files.load': /Load stays literal/,
  // `validateDoc`'s hand-written llm_call rules read the raw value.
  'llm_call.outputMode': /outputMode: Invalid option/,
  'llm_call.toolChoice': /toolChoice: Invalid option/,
};

/** A text field's choices, when it is a choice; the first is a value that runs. */
export function choicesOf(activity: string, field: string): readonly string[] | undefined {
  const entry = activityCatalog.get(activity);
  if (entry === undefined) return undefined;
  const { core } = unwrap(fieldsOf(entry.configSchema)[field]);
  const def = defOf(core) as (Def & { entries?: Record<string, string> }) | undefined;
  return def?.type === 'enum' && def.entries !== undefined ? Object.values(def.entries) : undefined;
}
