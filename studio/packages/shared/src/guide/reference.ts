import { getActivity } from '../catalog/registry.js';
import { RETIRED_LOWERINGS } from '../catalog/retired.js';
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_CATEGORY_LABELS,
  type ActivityCatalogEntry,
} from '../catalog/types.js';
import { FUNCTION_DOCS, functionDoc } from '../engine/functionDocs.js';
import { CONNECTION_KIND_LABELS } from '../schemas/connection.js';
import { DATASET_KIND_LABELS } from '../schemas/dataset.js';
import { fieldLabelOf, VALUE_TYPE_TITLES, type FieldLabel } from '../schemas/field-presentation.js';

/**
 * #1414 OR23 — the generated half of the user guide (`studio/docs/guide/`).
 *
 * A guide page is hand-written prose with one generated block between the two
 * markers below. The block is rendered here from the catalog and the function
 * docs, and a server test (`user-guide.test.ts`) fails when a committed block
 * differs from what this renders, so the guide cannot describe a field, an
 * output or a function the code no longer has. Pure, like the rest of `shared`:
 * the test does the file I/O.
 */
export const GUIDE_GENERATED_START =
  '<!-- generated:start (do not edit; see user-guide.test.ts) -->';
export const GUIDE_GENERATED_END = '<!-- generated:end -->';

/**
 * `page` with the text between the markers replaced by `block`, or `undefined`
 * when the page lacks either marker.
 */
export function replaceGeneratedBlock(page: string, block: string): string | undefined {
  const start = page.indexOf(GUIDE_GENERATED_START);
  const end = page.indexOf(GUIDE_GENERATED_END);
  if (start < 0 || end < start) return undefined;
  const head = page.slice(0, start + GUIDE_GENERATED_START.length);
  return `${head}\n${block}\n${page.slice(end)}`;
}

/** A table cell: one line, with `|` escaped so it cannot split the row. */
function cell(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
}

interface ZodDefLike {
  readonly type?: string;
  readonly innerType?: unknown;
  readonly in?: unknown;
  readonly defaultValue?: unknown;
  readonly shape?: Record<string, unknown>;
}

function defOf(schema: unknown): ZodDefLike | undefined {
  const def = (schema as { def?: unknown } | null | undefined)?.def;
  return typeof def === 'object' && def !== null ? (def as ZodDefLike) : undefined;
}

const OPTIONAL_WRAPPERS = new Set(['optional', 'default', 'prefault', 'nullish']);

/** The object shape under a config schema's wrappers, or `undefined` when it has none. */
function shapeOf(schema: unknown): Record<string, unknown> | undefined {
  let current = schema;
  for (let depth = 0; depth < 16; depth += 1) {
    const def = defOf(current);
    if (def === undefined) return undefined;
    if (def.type === 'object') return def.shape;
    const next = def.innerType ?? def.in;
    if (next === undefined) return undefined;
    current = next;
  }
  return undefined;
}

interface FieldFacts {
  label?: FieldLabel;
  optional: boolean;
  defaultValue?: unknown;
}

/** A field's label, and whether it may be left out, read through its wrappers. */
function fieldFacts(schema: unknown): FieldFacts {
  const facts: FieldFacts = { optional: false };
  let current = schema;
  for (let depth = 0; depth < 16; depth += 1) {
    facts.label ??= fieldLabelOf(current);
    const def = defOf(current);
    if (def?.type === undefined || def.innerType === undefined) break;
    if (OPTIONAL_WRAPPERS.has(def.type)) facts.optional = true;
    if (facts.defaultValue === undefined && def.defaultValue !== undefined) {
      facts.defaultValue =
        typeof def.defaultValue === 'function' ? def.defaultValue() : def.defaultValue;
    }
    current = def.innerType;
  }
  return facts;
}

function settingsTable(entry: ActivityCatalogEntry): string[] {
  const shape = shapeOf(entry.configSchema);
  if (shape === undefined || Object.keys(shape).length === 0) return [];
  const rows = Object.entries(shape).map(([key, schema]) => {
    const { label, optional, defaultValue } = fieldFacts(schema);
    const name = label === undefined ? `\`${key}\`` : label.title;
    const title = label?.unit === undefined ? name : `${name} (${label.unit})`;
    const notes: string[] = [];
    if (label?.description !== undefined) notes.push(label.description);
    if (label?.options !== undefined) {
      const choices = Object.entries(label.options).map(([v, t]) => `${t} (\`${v}\`)`);
      notes.push(`Choices: ${choices.join(', ')}.`);
    }
    if (defaultValue !== undefined) {
      const text = typeof defaultValue === 'string' ? defaultValue : JSON.stringify(defaultValue);
      notes.push(`Default: \`${text}\`.`);
    } else if (optional) notes.push('Optional.');
    return `| ${cell(title)} | \`${key}\` | ${cell(notes.join(' '))} |`;
  });
  return ['### Settings', '', '| Setting | Key | What it does |', '| --- | --- | --- |', ...rows];
}

function outputsTable(entry: ActivityCatalogEntry): string[] {
  if (entry.outputs.length === 0) return ['### Outputs', '', 'No outputs.'];
  const rows = entry.outputs.map((o) => {
    const type = VALUE_TYPE_TITLES[o.type] ?? o.type;
    return `| \`${o.name}\` | ${type} |${o.optional === true ? ' May be null. |' : ' |'}`;
  });
  return [
    '### Outputs',
    '',
    'Read an output in a later activity as `${nodes.<id>.output.<name>}`.',
    '',
    '| Output | Type | Note |',
    '| --- | --- | --- |',
    ...rows,
  ];
}

const kinds = (list: readonly string[], labels: Readonly<Record<string, string>>) =>
  list.map((k) => `${labels[k] ?? k} (\`${k}\`)`).join(', ');

function bindingLines(entry: ActivityCatalogEntry): string[] {
  const lines: string[] = [];
  if (entry.connectionKinds.length === 0) lines.push('- Needs no connection.');
  else if (entry.sinkConnectionKinds === undefined)
    lines.push(`- Connection: ${kinds(entry.connectionKinds, CONNECTION_KIND_LABELS)}.`);
  else {
    lines.push(`- Source connection: ${kinds(entry.connectionKinds, CONNECTION_KIND_LABELS)}.`);
    lines.push(`- Sink connection: ${kinds(entry.sinkConnectionKinds, CONNECTION_KIND_LABELS)}.`);
  }
  if (entry.datasetKinds !== undefined) {
    lines.push(`- Source dataset: ${kinds(entry.datasetKinds.source, DATASET_KIND_LABELS)}.`);
    if (entry.datasetKinds.sink !== undefined)
      lines.push(`- Sink dataset: ${kinds(entry.datasetKinds.sink, DATASET_KIND_LABELS)}.`);
  }
  return lines;
}

function paletteLine(entry: ActivityCatalogEntry): string | undefined {
  if (entry.inPalette !== false) return undefined;
  const retired = RETIRED_LOWERINGS[entry.type];
  if (retired !== undefined) {
    const to = getActivity(retired.to);
    const name = to?.title ?? retired.to;
    return `- Not in the toolbox: retired. A saved node of this type opens as [${name}](${retired.to}.md).`;
  }
  return '- Not in the toolbox: you reach it from another activity, or it opens from a saved pipeline.';
}

/** The generated block of one activity's guide page. */
export function renderActivityReference(entry: ActivityCatalogEntry): string {
  const facts = [
    `- Type: \`${entry.type}\``,
    `- Group: ${ACTIVITY_CATEGORY_LABELS[entry.category]}`,
    ...bindingLines(entry),
  ];
  const palette = paletteLine(entry);
  if (palette !== undefined) facts.push(palette);
  if (typeof entry.docsUrl === 'string')
    facts.push(`- Azure Data Factory counterpart: <${entry.docsUrl}>`);
  const settings = settingsTable(entry);
  return [
    '## Reference',
    '',
    entry.description,
    '',
    ...facts,
    '',
    ...(settings.length > 0 ? [...settings, ''] : []),
    ...outputsTable(entry),
  ].join('\n');
}

/**
 * The guide index's activity list: every catalog type, by toolbox group, linked
 * to its page under `activities/`. Types not in the toolbox come last in each
 * group, marked.
 */
export function renderActivityIndex(entries: Iterable<ActivityCatalogEntry>): string {
  const all = [...entries];
  return ACTIVITY_CATEGORIES.flatMap((category) => {
    const inGroup = all
      .filter((e) => e.category === category)
      .sort((a, b) => Number(a.inPalette === false) - Number(b.inPalette === false));
    if (inGroup.length === 0) return [];
    const items = inGroup.map((e) => {
      const hidden = e.inPalette === false ? ' (not in the toolbox)' : '';
      return `- [${e.title}](activities/${e.type}.md)${hidden}: ${e.description}`;
    });
    return [`### ${ACTIVITY_CATEGORY_LABELS[category]}`, '', ...items, ''];
  })
    .join('\n')
    .trimEnd();
}

/** The generated block of the expression function reference page. */
export function renderFunctionReference(): string {
  const sections = Object.keys(FUNCTION_DOCS).map((name) => {
    const doc = functionDoc(name);
    const examples = doc.examples.map((e) => `- \`\${${e.call}}\` → \`${e.result}\``);
    return [
      `### \`${name}\``,
      '',
      '```text',
      doc.signature,
      '```',
      '',
      doc.description,
      '',
      ...examples,
    ].join('\n');
  });
  return sections.join('\n\n');
}
