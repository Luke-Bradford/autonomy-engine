import { useId, useState, type ReactNode } from 'react';
import {
  INLINE_DATASET_KINDS,
  NEW_QUERY_TIMEOUT_SECONDS,
  datasetConfigSchema,
  datasetConnectionKindAdvisory,
  type ConnectionKind,
  type DatasetKind,
  type InlineDataset,
  type InlineDatasetKind,
  type Node,
  type SqlDialect,
} from '@autonomy-studio/shared';
import { AboutHelp } from '../../lib/HelpDisclosure';
import { LabelledControl } from '../../lib/LabelledControl';
import { RequiredMark } from '../../lib/form/RequiredMark';
import { RowList } from '../../lib/form/RowTable';
import type { FieldPicker, PickerTarget } from './ConfigFieldControl';
import { BindValueRow, ImportFromStatement, LiteralSqlField } from './BindValues';
import {
  configFieldTitle,
  deriveConfigFields,
  fieldSize,
  type ConfigField,
  type FieldSize,
} from './configForm';
import type { createCanvasStore } from './canvasStore';
import { ConnectionTables } from './ConnectionTables';
import { ReadFormat } from './ReadFormat';
import { SourcePreview } from './SourcePreview';
import { PickableInput } from './PickableInput';
import { DraftNumberField } from './DraftNumberField';
import { formatTimeoutDuration, parseTimeoutDuration } from '../triggers/formFields';
import {
  bindColumns,
  blankInlineSource,
  freshBindName,
  inlineUseKinds,
  reconcileKeyOrder,
  renameKey,
  sqlDialectOf,
  statementBindNames,
  withImportedBindNames,
} from './inlineSource';
import { Status } from '../../shell/announcer';

type Use = 'saved' | InlineDatasetKind;

const USE_LABELS: Record<Use, string> = {
  saved: 'Saved dataset',
  table: 'Table',
  query: 'Query',
  delimited: 'File (delimited text)',
  inline: 'Inline rows',
};

const PARAM_COLUMNS = bindColumns(true);

/**
 * Each kind's fields, read from the dataset schema both a saved and an inline
 * source are checked against, so their titles, notes and sizes are the saved
 * dataset form's and cannot drift from it.
 */
const FIELDS: Record<InlineDatasetKind, ReadonlyMap<string, ConfigField>> = {
  table: fieldsOf('table'),
  query: fieldsOf('query'),
  delimited: fieldsOf('delimited'),
  inline: fieldsOf('inline'),
};

function fieldsOf(kind: InlineDatasetKind): ReadonlyMap<string, ConfigField> {
  return new Map((deriveConfigFields(datasetConfigSchema(kind)) ?? []).map((f) => [f.name, f]));
}

function field(kind: InlineDatasetKind, name: string): ConfigField {
  const found = FIELDS[kind].get(name);
  if (found === undefined) throw new Error(`the ${kind} dataset schema has no '${name}'`);
  return found;
}

/** A field's `?`: its schema note, then (for a name) that it is never an expression. */
function about(f: ConfigField, extra?: string) {
  const note = [f.label?.description, extra].filter((s) => s !== undefined).join(' ');
  return note === '' ? undefined : { name: configFieldTitle(f), note };
}

/**
 * #1600 OR41 C1q-b (catalogue spec §4.1, Source "Database" row) — a database
 * source's **Use** Saved dataset · Table · Query, for every activity whose
 * source end takes a `table` or `query` dataset (Copy, Lookup).
 *
 * Saved dataset is the existing picker (`saved`). Table and Query write
 * `Node.inlineDatasets.source` through `setNodeInlineSource`, so the source is
 * read straight from the bound connection with no saved dataset. Each keystroke
 * writes through, coalesced per field into one undo step, as the override rows
 * do: there is no Apply to forget. The choice shown is read from the node, so
 * undo moves it too.
 *
 * The SQL, table and schema are LITERAL (catalogue §8): only a bind value takes
 * ⓕ, so a value can never become SQL and a name never comes from an expression.
 * The save gate says so too (`validateInlineDatasets`); this form simply offers
 * no ⓕ where the gate would refuse one, and the SQL's ⤢ editor has no flyout.
 *
 * The choice shows when the bound source connection is a store an inline kind
 * can live in, or when an inline source is already stored (a stored value is
 * never hidden; one under a connection that cannot hold it says so).
 */
export function InlineSourceEditor({
  store,
  node,
  sourceKinds,
  connectionKind,
  connectionId,
  picker,
  saved,
}: {
  store: ReturnType<typeof createCanvasStore>;
  node: Node;
  /** The activity's `datasetKinds.source`. */
  sourceKinds: readonly DatasetKind[];
  /** The kind of the connection bound to the source end, when one is known. */
  connectionKind: ConnectionKind | undefined;
  /** The saved source connection Preview reads; `undefined` when unset or a `${}`. */
  connectionId: string | undefined;
  picker: FieldPicker | undefined;
  /** The Saved dataset picker and its overrides. */
  saved: ReactNode;
}) {
  const inline = node.inlineDatasets?.source;
  const kinds = inlineUseKinds(node.type, sourceKinds, connectionKind);
  if (inline === undefined && kinds.length === 0) return <>{saved}</>;

  const use: Use = inline?.kind ?? 'saved';
  // A stored kind stays a choice even when the connection no longer suits it.
  const choices: Use[] = [
    'saved',
    ...INLINE_DATASET_KINDS.filter((k) => kinds.includes(k) || k === use),
  ];
  const write = (next: InlineDataset | undefined, coalesceKey?: string) =>
    store.getState().setNodeInlineSource(node.id, next, coalesceKey);
  const mismatch =
    inline === undefined || connectionKind === undefined
      ? null
      : datasetConnectionKindAdvisory(inline.kind, connectionKind);

  return (
    <>
      <LabelledControl
        label="Use"
        about={{
          name: 'Use',
          note: 'Saved dataset binds a dataset from Manage. Table, Query and File read the source connection directly, with no saved dataset. Inline rows are written here, as JSON, and read from no connection.',
        }}
      >
        {(id, describedBy) => (
          <select
            id={id}
            aria-describedby={describedBy}
            data-size={'m' satisfies FieldSize}
            value={use}
            onChange={(e) => {
              const next = e.target.value as Use;
              if (next === use) return;
              write(next === 'saved' ? undefined : blankInlineSource(next));
            }}
          >
            {choices.map((c) => (
              <option key={c} value={c}>
                {USE_LABELS[c]}
              </option>
            ))}
          </select>
        )}
      </LabelledControl>
      {inline === undefined && saved}
      {inline?.kind === 'table' && (
        <TableFields inline={inline} write={write} connectionId={connectionId} />
      )}
      {inline?.kind === 'query' && (
        <QueryFields
          inline={inline}
          write={write}
          picker={picker}
          dialect={sqlDialectOf(connectionKind)}
        />
      )}
      {inline?.kind === 'delimited' && (
        <DelimitedFields inline={inline} write={write} connectionId={connectionId} />
      )}
      {inline?.kind === 'inline' && (
        <InlineRowsFields inline={inline} write={write} picker={picker} />
      )}
      {mismatch !== null && (
        <Status className="contract-advisory">The inline source’s {mismatch}.</Status>
      )}
      {inline !== undefined && (
        <SourcePreview
          inline={inline}
          connectionId={connectionId}
          connectionParams={Object.keys(node.connectionParams ?? {}).length > 0}
          dialect={sqlDialectOf(connectionKind)}
        />
      )}
    </>
  );
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  return value === undefined || value === null ? '' : String(value);
}

const LITERAL_NAME = 'A literal name, never an expression.';

/** #1478 — an inline file's fields, in the saved delimited dataset form's order. */
const DELIMITED_KEYS = [
  'path',
  'header',
  'delimiter',
  'quote',
  'escape',
  'encoding',
  'nullValue',
  'dateFormat',
] as const;

/**
 * #1478 OR30 — a file in a folder as the source, kept with the pipeline: the
 * saved delimited dataset's fields, read from its schema. Only the path is
 * required; a blank optional field is dropped so its default applies. Every
 * field is literal: the reader confines the path to the connection's allowed
 * folders. Read format from file fills the format from the file's first bytes
 * (`ReadFormat`); the paste-a-path journey is a later slice.
 */
function DelimitedFields({
  inline,
  write,
  connectionId,
}: {
  inline: InlineDataset;
  write: (next: InlineDataset, coalesceKey?: string) => void;
  connectionId: string | undefined;
}) {
  const set = (key: string, value: unknown) => {
    const config = { ...inline.config };
    if (value === '' && key !== 'path') delete config[key];
    else config[key] = value;
    write({ kind: 'delimited', config }, typeof value === 'string' ? key : undefined);
  };
  return (
    <>
      {DELIMITED_KEYS.map((key) => {
        const f = field('delimited', key);
        const label = (
          <>
            {configFieldTitle(f)}
            {!f.optional && <RequiredMark />}
          </>
        );
        const note = key === 'path' ? 'Literal: ${} is not evaluated here.' : undefined;
        return (
          <LabelledControl key={key} label={label} about={about(f, note)}>
            {(id, describedBy) =>
              f.kind === 'boolean' ? (
                <input
                  id={id}
                  type="checkbox"
                  aria-describedby={describedBy}
                  checked={inline.config[key] === true}
                  onChange={(e) => set(key, e.target.checked)}
                />
              ) : f.kind === 'enum' ? (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  data-size={fieldSize(f)}
                  value={text(inline.config[key])}
                  onChange={(e) => set(key, e.target.value)}
                >
                  <option value="">{f.defaultText ?? ''}</option>
                  {(f.enumOptions ?? []).map((o) => (
                    <option key={o} value={o}>
                      {f.label?.options?.[o] ?? o}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={id}
                  aria-describedby={describedBy}
                  aria-required={!f.optional || undefined}
                  data-size={fieldSize(f)}
                  spellCheck={false}
                  placeholder={f.defaultText}
                  value={text(inline.config[key])}
                  onChange={(e) => set(key, e.target.value)}
                />
              )
            }
          </LabelledControl>
        );
      })}
      <ReadFormat inline={inline} connectionId={connectionId} write={write} />
    </>
  );
}

function TableFields({
  inline,
  write,
  connectionId,
}: {
  inline: InlineDataset;
  write: (next: InlineDataset, coalesceKey?: string) => void;
  connectionId: string | undefined;
}) {
  const set = (key: 'schema' | 'table', value: string) => {
    const config = { ...inline.config };
    // An empty schema is no schema: the key is dropped rather than stored as ''.
    if (key === 'schema' && value === '') delete config['schema'];
    else config[key] = value;
    write({ kind: 'table', config }, key);
  };
  return (
    <>
      {(['schema', 'table'] as const).map((key) => {
        const f = field('table', key);
        return (
          <LabelledControl
            key={key}
            label={
              <>
                {configFieldTitle(f)}
                {!f.optional && <RequiredMark />}
              </>
            }
            about={about(f, LITERAL_NAME)}
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                aria-required={!f.optional || undefined}
                data-size={fieldSize(f)}
                spellCheck={false}
                value={text(inline.config[key])}
                onChange={(e) => set(key, e.target.value)}
              />
            )}
          </LabelledControl>
        );
      })}
      <ConnectionTables
        inline={inline}
        connectionId={connectionId}
        // One choice is one undo step: no coalesce key, so it never merges
        // into the typing before it.
        choose={({ schema, name }) => {
          const config: Record<string, unknown> = { ...inline.config, table: name };
          if (schema === null) delete config['schema'];
          else config['schema'] = schema;
          write({ kind: 'table', config });
        }}
      />
    </>
  );
}

function QueryFields({
  inline,
  write,
  picker,
  dialect,
}: {
  inline: InlineDataset;
  write: (next: InlineDataset, coalesceKey?: string) => void;
  picker: FieldPicker | undefined;
  /** The source store's dialect; without one the statement's names are not derived. */
  dialect: SqlDialect | undefined;
}) {
  const raw = inline.config['parameters'];
  const parameters: Record<string, unknown> =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  // Shown in the rows' own order, not the record's (#1725, `reconcileKeyOrder`).
  const [shownNames, setShownNames] = useState<readonly string[]>(() => Object.keys(parameters));
  const names = reconcileKeyOrder(shownNames, Object.keys(parameters));
  if (names !== shownNames) setShownNames(names);
  const sqlField = field('query', 'sql');
  const sqlTitle = configFieldTitle(sqlField);
  const bindField = field('query', 'parameters');
  const bindTitle = configFieldTitle(bindField);
  const bindAbout = about(
    bindField,
    'Import from statement adds a row for each :name the statement uses. On postgres an array slice such as [1:hi] reads as :hi.',
  );
  const bindLabelId = useId();
  const bindNoteId = useId();
  const sql = text(inline.config['sql']);

  const withParameters = (next: Record<string, unknown>): InlineDataset => {
    const config = { ...inline.config };
    if (Object.keys(next).length > 0) config['parameters'] = next;
    else delete config['parameters'];
    return { kind: 'query', config };
  };
  // The statement's names, as its store's lexer finds them: what Import adds,
  // and what a stored row is checked against.
  const used = dialect === undefined ? undefined : statementBindNames(inline, dialect);
  const unbound = used?.filter((n) => !Object.prototype.hasOwnProperty.call(parameters, n)) ?? [];
  const rename = (from: string, to: string, i: number) =>
    write(withParameters(renameKey(parameters, from, to)), `param:${i}:name`);
  const timeoutField = field('query', 'queryTimeoutSeconds');
  const storedTimeout = inline.config['queryTimeoutSeconds'];
  const setTimeoutSeconds = (next: number | undefined) => {
    const config = { ...inline.config };
    if (next === undefined) delete config['queryTimeoutSeconds'];
    else config['queryTimeoutSeconds'] = next;
    write({ kind: 'query', config });
  };

  return (
    <>
      <LiteralSqlField
        title={sqlTitle}
        about={about(sqlField, 'Literal: ${} is not evaluated here.')}
        value={sql}
        onChange={(next, coalesce) =>
          write(
            { kind: 'query', config: { ...inline.config, sql: next } },
            coalesce ? 'sql' : undefined,
          )
        }
      />
      {/* The list's title and `?`, as a config field's row list draws them. */}
      <div className="object-list-label help-row">
        <span id={bindLabelId}>{bindTitle}</span>
        {bindAbout !== undefined && (
          <AboutHelp name={bindAbout.name} noteId={bindNoteId}>
            {bindAbout.note}
          </AboutHelp>
        )}
      </div>
      <RowList
        columns={PARAM_COLUMNS}
        label={bindTitle}
        count={names.length}
        addLabel="Add bind value"
        addTitle="A :name in the statement, and the value bound to it"
        onAdd={() => write(withParameters({ ...parameters, [freshBindName(names)]: '' }))}
        actions={
          used !== undefined && (
            <ImportFromStatement
              used={used}
              unbound={unbound}
              onImport={() => write(withParameters(withImportedBindNames(parameters, unbound)))}
            />
          )
        }
      >
        {names.map((name, i) => (
          <BindValueRow
            // By position, so renaming a row does not remount it mid-typing.
            key={i}
            label={`Bind value ${i + 1}`}
            name={name}
            value={parameters[name]}
            others={names.filter((n) => n !== name)}
            typed
            picker={picker}
            target={bindTarget(name)}
            advisory={
              used !== undefined && !used.includes(name)
                ? 'Not in the statement, so it is not bound.'
                : null
            }
            columnCount={PARAM_COLUMNS.length}
            onRename={(to) => rename(name, to, i)}
            onValue={(v, coalesce) =>
              write(
                withParameters({ ...parameters, [name]: v }),
                coalesce ? `param:${i}:value` : undefined,
              )
            }
            onRemove={() => {
              const next = { ...parameters };
              delete next[name];
              write(withParameters(next));
            }}
          />
        ))}
      </RowList>
      {/* Literal, like the statement: a run resolves `${}` in bind values only. */}
      <DraftNumberField
        label={timeoutField.label?.title ?? timeoutField.name}
        unit={timeoutField.label?.unit}
        stored={typeof storedTimeout === 'number' ? storedTimeout : undefined}
        parse={parseTimeoutDuration}
        format={formatTimeoutDuration}
        inputMode="text"
        placeholder="none"
        about={
          about(
            timeoutField,
            `Literal here. A new Query starts at ${formatTimeoutDuration(NEW_QUERY_TIMEOUT_SECONDS)} (2 hours).`,
          )?.note
        }
        onCommit={setTimeoutSeconds}
      />
    </>
  );
}

/**
 * #1600 OR41 C2b — Inline rows: the rows themselves, a JSON array of objects,
 * with ⓕ so an earlier activity's rows can be copied (`${nodes.x.output.rows}`).
 * Save checks literal rows (`inlineRowsContentIssue`); dynamic rows are checked
 * when the run resolves them.
 */
function InlineRowsFields({
  inline,
  write,
  picker,
}: {
  inline: InlineDataset;
  write: (next: InlineDataset, coalesceKey?: string) => void;
  picker: FieldPicker | undefined;
}) {
  const f = field('inline', 'content');
  const title = configFieldTitle(f);
  return (
    <PickableInput
      value={text(inline.config['content'])}
      onChange={(content) => write({ kind: 'inline', config: { content } }, 'content')}
      placeholder='[{"id": 1, "name": "Ada"}]'
      picker={picker}
      pickerName={title}
      target={INLINE_ROWS_TARGET}
      about={about(f)}
      required
    >
      <span>
        {title}
        <RequiredMark />
      </span>
    </PickableInput>
  );
}

/** Where the ⓕ flyout places Inline rows' content. */
const INLINE_ROWS_TARGET: PickerTarget = {
  place: (n, v) => {
    const source = n.inlineDatasets?.source;
    if (source === undefined) return n;
    return {
      ...n,
      inlineDatasets: { source: { ...source, config: { ...source.config, content: v } } },
    };
  },
  baseline: 'stored',
};

/** Where the ⓕ flyout places a bind value: the inline source's `parameters`, by its stored name. */
function bindTarget(name: string): PickerTarget {
  return {
    place: (n, v) => {
      const source = n.inlineDatasets?.source;
      if (source === undefined) return n;
      const current = source.config['parameters'];
      const params =
        current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {};
      return {
        ...n,
        inlineDatasets: {
          source: { ...source, config: { ...source.config, parameters: { ...params, [name]: v } } },
        },
      };
    },
    baseline: 'stored',
  };
}
