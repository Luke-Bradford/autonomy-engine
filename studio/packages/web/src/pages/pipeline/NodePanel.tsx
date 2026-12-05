import { CANVAS_NOTICE_MS } from './canvasNotice';
import { Fragment, useCallback, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { ArrowResetRegular, BracesRegular, FormRegular } from '@fluentui/react-icons';
import {
  autoMapMapping,
  checkSinkCoverage,
  checkSourceDrift,
  projectMappingRows,
  splitUnwritten,
  partitionSourceAdvisory,
  formatZodIssues,
  switchedOffNodeIds,
  isInactive,
  getActivity,
  authorsCallBlob,
  type CallConfig,
  type ConnectionKind,
  type ConnectionPublic,
  type Dataset,
  type Node,
  type ActivityBindingSlot,
  bindsSourceDataset,
  COPY_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
} from '@autonomy-studio/shared';
import { InlineSourceEditor } from './InlineSourceEditor';
import { ScriptBlocksEditor } from './ScriptBlocksEditor';
import { sqlDialectOf } from './inlineSource';
import {
  connectionSlotReason,
  eligibleForBinding,
  type ConnectionSlotSide,
} from './bindingPickers';
import { ConnectionPicker } from './ConnectionPicker';
import type { ConnectionColumnRequest } from './connectionColumnRequest';
import { createCanvasStore } from './canvasStore';
import { useExpressionPicker } from './useExpressionPicker';
import { useCanvasGraph } from './canvasSelectors';
import { ConfigEditor } from './ConfigEditor';
import { useConfigEditor } from './useConfigEditor';
import { KeyColumnsChoice } from './KeyColumnsChoice';
import { autoMappableField, describeSkips } from './copyMappingAids';
import { PanelHeader } from './PanelHeader';
import { activityHelpPath } from '../help/guidePages';
import { CallPanel } from './CallPanel';
import type { FieldChoices, FieldPicker } from './ConfigFieldControl';
import { variableWriteChoices } from './variableChoices';
import { ParamOverridesEditor } from './ParamOverridesEditor';
import { datasetOptionLabel } from '../../lib/resourceOptionLabel';
import {
  connectionOverrideResource,
  datasetOverrideResource,
  type OverrideResource,
} from './paramOverrides';
import { activityLabels } from './activityLabel';
import {
  deriveConfigFields,
  emptyControlValue,
  formatFieldValue,
  isRowList,
  parseFieldInput,
  changedConfigKeys,
  payloadSignature,
  readConfigDraft,
  saveableConfigOf,
  schemaPrecheckCandidate,
  seedFieldInputs,
  type ConfigDraft,
  type ConfigField,
} from './configForm';
import {
  applicableFieldNames,
  issuesOfShownFields,
  nodeTypeTabs,
  undrawnFieldNames,
  offeredFieldOptions,
} from './activityTabs';
import { activityModeTitle } from './activityModes';
import { isOwnPolicyIssue } from './canvasDoc';
import { SubjectIssues } from './SubjectIssues';
import { useSubjectIssues } from './issueContext';
import { NodeGeneral } from './NodeGeneral';
import { PanelTabs } from './PanelTabs';
import { refusalLead, tabStatusMark, tabStatuses } from './tabStatus';
import { useTransientNotice } from './useTransientNotice';
import { type NodeTab } from '../../stores/uiStore';
import { AboutHelp } from '../../lib/HelpDisclosure';
import { RowMoreMenu } from '../../lib/RowMoreMenu';
import { LabelledControl } from '../../lib/LabelledControl';
import { useBigDocDeferred } from './useBigDocDeferred';
import { Status } from '../../shell/announcer';

/**
 * #996 M5 slice 4c (#1139) — one end of a paired DATASET binding. (The
 * connection ends are `ConnectionPicker` since #1477 slice 5b.)
 *
 * Two of these replace what would otherwise be two copies of the same JSX. It keeps that picker's a11y idiom deliberately: the
 * label text sits INSIDE the `<label>` that wraps the control, so the accessible
 * name comes from the association rather than from a hand-written `aria-label`
 * that could drift from what is drawn.
 *
 * `options` are pre-labelled by the caller (`datasetOptionLabel`).
 */
function BindingSelect({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: string | undefined;
  options: { id: string; label: string }[];
  onPick: (id: string | undefined) => void;
}) {
  return (
    <LabelledControl label={label}>
      {(id) => (
        <select id={id} value={value ?? ''} onChange={(e) => onPick(e.target.value || undefined)}>
          <option value="">— none —</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </LabelledControl>
  );
}

/** A copy of `config` without the `outputs` key — see `NodePanel` for why neither editor holds it. */
function withoutOutputs(config: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...config };
  delete rest.outputs;
  return rest;
}

/** A node's two-mode config draft, seeded from its stored config (minus `outputs`). */
function seedNodeDraft(
  kind: string,
  config: Record<string, unknown>,
  fields: readonly ConfigField[] | null,
  jsonMode: boolean,
): ConfigDraft<string> {
  return {
    kind,
    config,
    inputs: seedFieldInputs(fields, config),
    jsonText: JSON.stringify(config, null, 2),
    jsonMode,
  };
}

/**
 * #1304 — the overridable view of the bound row, or `null` when this workspace
 * does not list it (see `ParamOverridesEditor.resource`).
 */
function overrideResourceFor<T extends { id: string }>(
  rows: readonly T[],
  id: string,
  view: (row: T) => OverrideResource,
): OverrideResource | null {
  const row = rows.find((r) => r.id === id);
  return row === undefined ? null : view(row);
}

/**
 * #1304 — one dataset end's overrides. Rendered only for an end the DOC binds.
 * A half-picked pending end is not in `datasetIds`, and `validateDoc` refuses
 * `datasetParams` for an end with no binding.
 */
function DatasetOverrides({
  store,
  node,
  side,
  datasets,
  picker,
}: {
  store: ReturnType<typeof createCanvasStore>;
  /** The DOC's node, never a pending half-pick. */
  node: Node | undefined;
  side: 'source' | 'sink';
  datasets: readonly Dataset[];
  picker: FieldPicker | undefined;
}) {
  const bound = node?.datasetIds?.[side];
  if (node === undefined || bound === undefined) return null;
  const nodeId = node.id;
  return (
    <ParamOverridesEditor
      legend={side === 'source' ? 'Source dataset overrides' : 'Sink dataset overrides'}
      noun="dataset"
      resource={overrideResourceFor(datasets, bound, datasetOverrideResource)}
      value={node.datasetParams?.[side]}
      onChange={(next, key) => store.getState().setNodeParamOverrides(nodeId, side, next, key)}
      picker={picker}
      place={(n, key, v) => ({
        ...n,
        datasetParams: {
          ...n.datasetParams,
          [side]: { ...n.datasetParams?.[side], [key]: v },
        },
      })}
    />
  );
}

/**
 * Editor for one activity node.
 *
 * Settings are authored through a FORM derived from the activity's own
 * `configSchema` (U7 — `configForm.ts` owns the derivation and the apply
 * semantics). The whole-config JSON editor it replaced remains reachable two
 * ways: as an opt-in toggle, and as the automatic surface when a value already
 * saved cannot round-trip through its control. Either path validates against
 * `configSchema` before committing, so an invalid blob never reaches the store —
 * a UX pre-check only; `validateDoc` on the server remains the gate.
 *
 * The two-mode editor itself is the SHARED one the connection and dataset forms
 * use (`useConfigEditor` + `ConfigEditor`, #1088): one toggle idiom, one parse
 * rule, and a toggle that commits the draft it leaves rather than hiding it.
 *
 * The internal `outputs` contract — seeded by `lowerPipelineNodes` on creation
 * AND on load since #526, and authored by U16 — is held by neither editor: the
 * draft is the config WITHOUT it, and Apply puts the stored one back
 * (`withStoredOutputs`). Every OTHER key no derived field owns is preserved by
 * `assembleConfig`'s general rule, which `legacyExtra` in the tests exercises.
 *
 * The connection dropdown is filtered to the kinds this activity accepts.
 * Container membership is not here (#1597): it is a canvas fact, authored by
 * dragging into a box or through the canvas context menu's Move into ▸.
 */
export function NodePanel({
  store,
  connections,
  nodeId,
  nodeType,
  config,
  connectionId,
  call,
  datasets,
  tab,
  onTab,
  onConnectionColumn,
}: {
  store: ReturnType<typeof createCanvasStore>;
  connections: ConnectionPublic[];
  datasets: Dataset[];
  nodeId: string;
  nodeType: string;
  config: Record<string, unknown>;
  connectionId: string | undefined;
  /** #425 — the structural call blob, passed through to `CallPanel` for a call node. */
  call: CallConfig | undefined;
  /** #852 — the dock's lifted tab choice; see `PanelTabs`. */
  tab?: NodeTab;
  onTab?: (tab: NodeTab) => void;
  /** #1477 slice 5 — open the editor's connection column; absent, no ＋ New and no Edit. */
  onConnectionColumn?: (request: ConnectionColumnRequest, opener: HTMLElement) => void;
}) {
  const entry = getActivity(nodeType);
  // Edit config WITHOUT the internal `outputs` contract.
  const outputs = config.outputs;
  const editable = withoutOutputs(config);

  // U8a — the whole doc, read reactively, because which references are legal
  // here is a property of the GRAPH: adding an upstream edge changes the answer
  // while this panel is open.
  const graph = useCanvasGraph(store);
  const { nodes: docNodes, containers: docContainers, variables: docVariables } = graph;
  // #1411 OR20 — the expression picker re-runs the doc validator to judge each
  // candidate, so on a big doc it reads a DEFERRED copy of the graph, as the
  // editor's own validation does: a keystroke in this panel paints first.
  const checked = useBigDocDeferred(graph, graph.nodes.length);
  /**
   * Every activity's identifying name (#878), built ONCE for this panel and read
   * by both surfaces that need one — the heading below and the expression
   * picker's producer list. Two constructions would be two answers that merely
   * happen to agree.
   */
  const nodeNames = useMemo(() => activityLabels(checked.nodes), [checked.nodes]);
  /* #863 — what the validator says is wrong with THIS node. Its own policy
     refusals are left to `PolicyEditor`, which lists them beside the fields
     that cause them; showing them here too would print each one twice. */
  const attributed = useSubjectIssues('node', nodeId);
  const ownIssues = useMemo(
    () => attributed.filter((issue) => !isOwnPolicyIssue(issue.raw, nodeId)),
    [attributed, nodeId],
  );
  const policyElsewhere = {
    count: attributed.length - ownIssues.length,
    where: 'Run policy, on the General tab',
  };
  const picker = useExpressionPicker(
    checked.nodes,
    checked.edges,
    checked.containers,
    checked.params,
    checked.variables,
    checked.globals,
    { kind: 'node', nodeId },
    nodeNames,
  );

  /**
   * What this panel is a panel FOR.
   *
   * It used to read `entry?.title` — a fourth hand-rolled copy of
   * `activityLabel`, and one that names the activity's KIND. With two
   * `http_request` nodes on the canvas the box now reads "HTTP request 2" while
   * its own panel said "HTTP request", which is the disagreement `activityLabel`'s
   * docblock exists to prevent. Falls back to the catalog title, then the raw
   * type, for a node the doc no longer holds.
   */
  const nodeName = nodeNames.get(nodeId) ?? entry?.title ?? nodeType;
  // #1694 OR42 — which way the `⋯` menu's switch goes.
  const nodeInactive = docNodes.some((n) => n.id === nodeId && isInactive(n));

  // U7 — the per-activity form, derived from the activity's own `configSchema`
  // (see `configForm.ts` for why the schema, not hand-written metadata, is the
  // source). `null` when the schema is not object-rooted.
  const fields = useMemo(() => (entry ? deriveConfigFields(entry.configSchema) : null), [entry]);

  const [draft, setDraft] = useState(() => seedNodeDraft(nodeType, editable, fields, false));
  const [error, setError] = useState<string | null>(null);
  // Declared HERE, above the render-phase re-seed below that clears it.
  const [autoMapNotice, showAutoMapNotice, clearAutoMapNotice] =
    useTransientNotice(CANVAS_NOTICE_MS);

  // A node has exactly one "kind" — its activity — so there are never carried
  // keys. A schema that is not object-rooted derives no form at all, and the
  // page forces JSON for it. Memoised on `fields` because `useConfigEditor`
  // keys its view on these; `fields` is stable per catalog entry.
  const fieldsFor = useCallback(() => ({ fields: fields ?? [], carried: [] }), [fields]);
  const forcedJson = useCallback(() => fields === null, [fields]);
  // Whether a value is UNRENDERABLE is judged on the draft's config, every
  // render: a value whose type disagrees with its control cannot round-trip, so
  // the node falls back to the JSON editor rather than corrupting the doc on an
  // apply the author thinks touched one other field — and the moment they
  // repair it, the form becomes available again.
  const editor = useConfigEditor({
    form: draft,
    onChange: setDraft,
    setError,
    fieldsFor,
    forcedJson,
  });

  // #1477 OR29 — what Apply would write, as one comparable string, so Revert is
  // live only once the draft differs from the node. Read the way an
  // unsaved-changes guard reads a resource form (`saveableConfigOf`): switching
  // between fields and JSON is not an edit, and an unreadable draft counts as one.
  const signatureOf = (d: ConfigDraft<string>) =>
    payloadSignature(saveableConfigOf(d, fieldsFor, forcedJson));
  // The draft as it was seeded — what Revert returns to, and what each tab's
  // pending mark (#1477 tab-label status) compares against, key by key.
  const [seed, setSeed] = useState(draft);
  const seedSignature = useMemo(
    () => payloadSignature(saveableConfigOf(seed, fieldsFor, forcedJson)),
    [seed, fieldsFor, forcedJson],
  );
  const dirty = signatureOf(draft) !== seedSignature;
  // A refused Apply's pre-check, kept with the paths it named so each tab label
  // can count its own. It counts only while its message is the one on screen,
  // as the message itself does: until the next Apply, Revert, view switch or
  // re-seed, or another error replaces it.
  const [applyRefusal, setApplyRefusal] = useState<{
    message: string;
    paths: readonly (readonly PropertyKey[])[];
  } | null>(null);

  // #844 V6 — a variable writer names its variable from the DECLARED list, the
  // one thing its `variable` field may hold. The chooser only fills the draft,
  // exactly as typing would; Apply is still the act that writes the node. A
  // name that is no longer declared (renamed or deleted on the Variables tab)
  // leaves the chooser on its placeholder, and the node's own issue list says
  // why.
  // #1600 C12a — and a Set variable's chooser follows its Operation as drafted,
  // so choosing Append narrows the list to arrays before Apply.
  const draftOperation = editor.inputs['operation'];
  const variableChoices = useMemo(
    () => variableWriteChoices(nodeType, draftOperation, docVariables),
    [nodeType, draftOperation, docVariables],
  );
  const choicesFor = (fieldName: string): FieldChoices | undefined =>
    fieldName === 'variable' && variableChoices !== undefined
      ? {
          label: 'Declared variable',
          ...variableChoices,
          onChoose: (value) => editor.setInput('variable', value),
        }
      : undefined;

  // Re-seed the draft whenever a DIFFERENT config object arrives.
  //
  // Without this, applying in JSON mode and then switching back to the form
  // would show — and apply — the form's MOUNT-TIME values over the author's
  // JSON edit, silently reverting work with no message. Re-seeding on identity
  // is `ParamRow`'s precedent above, and safe for the same reason: the store's
  // `map` preserves element identity for untouched nodes, so a new `config`
  // object arrives exactly when this node's config was replaced. The author's
  // mode choice survives it.
  //
  // A render-phase set-on-prop-change, not an effect — React's derived-state
  // pattern, which this repo's React 19 lint permits where `useEffect` + setState
  // would not be.
  const [syncedConfig, setSyncedConfig] = useState(config);
  if (syncedConfig !== config) {
    setSyncedConfig(config);
    const seeded = seedNodeDraft(nodeType, editable, fields, draft.jsonMode);
    setDraft(seeded);
    setSeed(seeded);
    setError(null);
    // The auto-map line describes a DRAFT. A new `config` identity means that
    // draft is gone (usually because Apply just committed it), so a notice still
    // saying "Apply config to save" would be telling the author to do something
    // they have already done.
    clearAutoMapNotice();
  }

  // #996 M5 slice 4c (#1139) — a PAIRED activity (`copy`) binds two connections
  // and two datasets instead of one connection. Read from the CATALOG, never
  // inferred from the node: that is the executor's own rule
  // (`executor.ts` — "a node's shape is operator input"), and a panel that
  // inferred pairing from a stray `connectionIds` would offer a binding the
  // dispatch would then ignore.
  const sinkConnectionKinds = entry?.sinkConnectionKinds;
  const datasetKinds = entry?.datasetKinds;
  const paired = sinkConnectionKinds !== undefined;
  const pending = useStore(store, (s) => s.pendingBindings[nodeId]);
  const thisNode = docNodes.find((n) => n.id === nodeId);
  // The node's COMMITTED pair wins; `pendingBindings` only ever holds the
  // half-picked remainder (see `canvasStore.pendingBindings`).
  const boundConnections = thisNode?.connectionIds ?? pending?.connections;
  const boundDatasets = thisNode?.datasetIds ?? pending?.datasets;
  // #1221 M12 slice 2 — which connection the SOURCE dataset list is narrowed by.
  // A paired activity (`copy`) binds it on `connectionIds.source`; an UNPAIRED
  // one (`lookup`) has no pair at all and binds the singular `connectionId`, so
  // reading only the pair left `boundConnections?.source` permanently
  // `undefined` there and the connection axis silently degraded to kind-only —
  // offering every `table` dataset in the workspace, including ones on stores
  // the node is not bound to, which slice 4a refuses at dispatch with
  // `DATASET_CONNECTION_MISMATCH`. Falling back rather than branching on
  // `paired`: the pair is authoritative where it exists, and `validateDoc`
  // refuses the two fields together, so they can never disagree.
  const sourceConnectionId = boundConnections?.source ?? thisNode?.connectionId;
  const sourceConnection = connections.find((c) => c.id === sourceConnectionId);
  // #1600 OR41 C8c — `datasetKinds.optionalOn`: on this kind the node may bind
  // no dataset at all, so the Source tab asks nothing of it while none is bound.
  // C8c-2 — the picker is still drawn there, with "— none —": a file system's
  // Get metadata reads a path or a delimited or Excel dataset.
  const datasetOptionalHere =
    sourceConnection !== undefined &&
    entry?.datasetKinds?.optionalOn?.includes(sourceConnection.kind) === true &&
    (thisNode === undefined || !bindsSourceDataset(thisNode)) &&
    pending?.datasets?.source === undefined;
  // A pair the author has STARTED but not finished. It is not on the node, so it
  // is not saved — and saying so is the point: without this the first pick would
  // survive on screen, vanish on reload, and look like the canvas lost it.
  const halfBound =
    (paired && thisNode?.connectionIds === undefined && boundConnections !== undefined) ||
    (datasetKinds !== undefined &&
      thisNode?.datasetIds === undefined &&
      boundDatasets !== undefined);

  /**
   * Validate a candidate settings blob against the activity's own schema.
   *
   * A UX PRE-CHECK, never the gate. Several activities' `configSchema` is palette
   * metadata whose real constraints live server-side in `validateDoc`, so a clean
   * result here does not mean the version will save — it only spares the author a
   * round-trip to a 400 they were going to get anyway.
   */
  function schemaIssues(
    candidate: Record<string, unknown>,
  ): { message: string; paths: PropertyKey[][] } | null {
    if (!entry) return null;
    // #1600 C0c — an inactive activity may hold an unfinished config (ADF's
    // placeholder use): the save gate skips it, so Apply must not refuse it.
    // #1600 C0e — and so may one inside an inactive container.
    if (thisNode !== undefined && switchedOffNodeIds(docNodes, docContainers).has(thisNode.id))
      return null;
    const check = entry.configSchema.safeParse(schemaPrecheckCandidate(candidate, fields));
    if (check.success) return null;
    // #1600 C12b — a required field the panel does not draw is not refused here.
    const issues = issuesOfShownFields(entry, fields ?? [], candidate, check.error.issues);
    if (issues.length === 0) return null;
    return {
      message: formatZodIssues(issues),
      paths: issues.map((i) => i.path),
    };
  }

  /**
   * The stored `outputs` contract put back onto what the editor produced — and
   * any `outputs` the author typed into the JSON dropped, because U16 owns it
   * and this editor never showed it. Omitted when the node had none.
   */
  function withStoredOutputs(next: Record<string, unknown>): Record<string, unknown> {
    const rest = withoutOutputs(next);
    return outputs === undefined ? rest : { ...rest, outputs };
  }

  function apply() {
    // `readConfigDraft` reads whichever draft is ON SCREEN — the one answer to
    // "what would Apply write" that the connection and dataset forms share.
    const drafted = readConfigDraft(editor.jsonMode, draft, editor.fields);
    if (!drafted.ok) {
      setError(drafted.message);
      return;
    }
    // #1600 C12b — a field the panel does not draw is not written (the JSON
    // editor shows every key, so it drops none).
    const undrawn = editor.jsonMode
      ? []
      : undrawnFieldNames(entry, editor.fields, editor.inputs, editable, sourceConnection?.kind);
    const read = {
      config: withoutKeys(drafted.config, undrawn),
      owned: withoutKeys(drafted.owned, undrawn),
    };
    // Stripped before the pre-check too: a `.strict()` schema would otherwise
    // refuse a typed `outputs` as an unknown key the author cannot see is dropped.
    const issues = schemaIssues(withoutOutputs(read.owned));
    setApplyRefusal(issues);
    if (issues) {
      setError(issues.message);
      return;
    }
    setError(null);
    store.getState().updateNodeConfig(nodeId, withStoredOutputs(read.config));
  }

  // A call node stores its settings in `node.call`, not `node.config`, so this
  // generic `node.config` editor cannot author it — validating the edited blob
  // against `entry.configSchema` (`CallConfigSchema`) would always fail
  // (`pipelineVersionId` lives in `node.call`, unseen here). #425 replaced the
  // read-only stub that used to stand here with `CallPanel`, the dedicated editor
  // for that blob. (The hooks above run unconditionally — this early return only
  // skips the editor JSX.)
  //
  // ---- #1170 M8 slice 2 — the copy mapping's authoring aids ----
  //
  // Everything here reads a dataset's DECLARED columns, which §7 calls schema
  // (1) — a mutable authoring aid. The dispatch gate deliberately reads the
  // store's ACTUAL columns (3) instead, so none of this may ever refuse
  // anything: it advises, and a stale declared list is a wrong warning rather
  // than a blocked copy.
  const mappingField = useMemo(() => autoMappableField(fields), [fields]);
  const sourceDataset = datasets.find((d) => d.id === boundDatasets?.source);
  const sinkDataset = datasets.find((d) => d.id === boundDatasets?.sink);

  /**
   * The draft mapping, projected exactly the way Apply will project it.
   *
   * `parseFieldInput` is the ONE draft→config rule (it owns "a cleared optional
   * cell omits its key" and every per-cell kind), so going through it makes the
   * advisory describe what Apply would actually write rather than a second
   * reading of the same cells.
   *
   * The `null` branch is DEFENSIVE and unreachable for this field as it stands:
   * `parseFieldInput` refuses only a `number` cell ("must be a number"), and the
   * mapping element is four text/enum cells. It is kept because the cell that
   * makes it live is one schema edit away — add a numeric cell (a batch size, a
   * column width) and a half-typed value would otherwise reach the aids as a
   * shape that does not exist. A test for it would assert nothing today, so
   * there is not one.
   */
  // Depends on the MAPPING CELL, not on `inputs`. Every edit in the panel
  // replaces the whole `inputs` object (`editor.setInput`) while leaving
  // the other keys' identities intact, so keying on the object would recompute
  // this — and the `mappedRows`/advisory chain below it — on every keystroke in
  // an unrelated field.
  const mappingInput = mappingField ? draft.inputs[mappingField.name] : undefined;
  const draftMapping = useMemo(() => {
    if (!mappingField) return null;
    const parsed = parseFieldInput(mappingField, mappingInput ?? emptyControlValue(mappingField));
    if (!parsed.ok || parsed.omit || !Array.isArray(parsed.value)) return null;
    return parsed.value as readonly Record<string, unknown>[];
  }, [mappingField, mappingInput]);

  /**
   * The draft rows that actually claim a sink column.
   *
   * A row whose `sink` is still blank — "Add column mapping row" inserts an empty one —
   * names nothing yet, so counting it would report a column as written before
   * the author has said which.
   *
   * The projection itself is SHARED (#1185): M9's dataset detail page reads the
   * same advisory off a stored mapping, and two hand-written readings of one
   * shape is the drift `copy-automap.ts` exists to prevent. `unnamed` is dropped
   * here — this panel already shows the blank row it counts.
   */
  const mappedRows = useMemo(() => projectMappingRows(draftMapping ?? []).rows, [draftMapping]);

  const sourceAdvisory =
    mappingField && sourceDataset && draftMapping !== null
      ? checkSourceDrift(
          mappedRows,
          sourceDataset.columns.map((c) => c.name),
        )
      : null;
  const sinkAdvisory =
    mappingField && sinkDataset && draftMapping !== null
      ? checkSinkCoverage(mappedRows, sinkDataset.columns)
      : null;
  // The two sides are deliberately asymmetric on an EMPTY mapping.
  // `checkSourceDrift` reports nothing unmapped for one (listing every source
  // column would bury `.min(1)`'s refusal under a warning about its
  // consequence), while the sink side still names its NOT NULL columns —
  // because those are what makes the copy unrunnable, and they are exactly what
  // the author needs to see before pressing Auto-map.
  const { required: requiredUnwritten, optional: optionalUnwritten } = splitUnwritten(
    sinkAdvisory?.notWritten ?? [],
  );

  // #1694 OR42 item 4 — why Auto-map is off, as a short state beside it, not a
  // sentence. It names the side that is missing, and is the button's
  // description too.
  const autoMapBlocked =
    sourceDataset === undefined && sinkDataset === undefined
      ? 'No datasets bound'
      : sourceDataset === undefined
        ? 'No source dataset'
        : sinkDataset === undefined
          ? 'No sink dataset'
          : draftMapping === null
            ? 'Mapping row unfinished'
            : null;

  function runAutoMap() {
    if (!mappingField || !sourceDataset || !sinkDataset || draftMapping === null) return;
    // Three distinct no-op outcomes, named apart. `columns: []` is a
    // DELIBERATELY authorable state ("this table has none"), so collapsing it
    // into "nothing matched" would send the author looking at their column
    // names when the answer is that a dataset declares no columns at all.
    if (sourceDataset.columns.length === 0 || sinkDataset.columns.length === 0) {
      showAutoMapNotice(
        sourceDataset.columns.length === 0
          ? `${sourceDataset.name} declares no columns, so there is nothing to map from.`
          : `${sinkDataset.name} declares no columns, so there is nothing to map to.`,
      );
      return;
    }
    const result = autoMapMapping(
      sourceDataset.columns,
      sinkDataset.columns,
      mappedRows.map((r) => r.sink),
    );
    if (result.rows.length === 0) {
      // The draft is left ALONE, not cleared: a press that matches nothing must
      // not cost the author the rows they wrote by hand.
      showAutoMapNotice(`No new columns matched.${describeSkips(result)}`);
      return;
    }
    const rendered = formatFieldValue(mappingField, [...draftMapping, ...result.rows]);
    if (!rendered.ok) {
      // Unreachable for rows this module built — but that refusal is the
      // property that keeps the button honest if the mapping element ever
      // changes shape, so it is reported rather than swallowed.
      setError(`Auto-map could not fill the mapping: ${rendered.reason}`);
      return;
    }
    // Into the DRAFT, never `updateNodeConfig`: the author reviews the rows and
    // commits them with Apply, which is what puts them through `schemaIssues`.
    // `ExpressionPicker` writes a computed value the same way.
    editor.setInput(mappingField.name, rendered.value);
    showAutoMapNotice(
      `Mapped ${result.rows.length} column${result.rows.length === 1 ? '' : 's'}.` +
        `${describeSkips(result)} Apply to save.`,
    );
  }

  /**
   * #1477 OR29 — the tabs after "General", as the catalog declares them. One
   * resolved list read by the tab strip, the tab bodies and the landing choice.
   */
  const typeTabs = useMemo(() => nodeTypeTabs(entry, fields ?? []), [entry, fields]);
  const landing = typeTabs[0].key;
  const offered = (key: NodeTab | undefined): key is NodeTab =>
    key !== undefined && (key === 'general' || typeTabs.some((t) => t.key === key));
  // The lifted choice is honoured when THIS node has that tab, and otherwise the
  // node opens on its first type tab — without writing the store, so the choice
  // survives a visit to a node that lacks it (Copy's Mapping, an HTTP node, back
  // to Copy: Mapping again). The local copy keeps a panel rendered without a
  // host (a unit test) switching tabs, and tells the JSON editor which tab it is on.
  const [ownTab, setOwnTab] = useState<NodeTab>(() => (offered(tab) ? tab : landing));
  const currentTab: NodeTab = offered(tab) ? tab : offered(ownTab) ? ownTab : landing;
  const chooseTab = (next: NodeTab) => {
    setOwnTab(next);
    onTab?.(next);
  };

  // #1477 OR29 — each tab label's status: its problems (the validator's, and a
  // refused Apply's), an edit not yet on the node, or its required settings filled.
  // Gated on `dirty`, which already discounts a switch between fields and JSON.
  // Half-typed JSON cannot be pinned to a key, and marking whichever tab shows
  // the JSON would move the mark as the author changes tab, so no tab is.
  const changedKeys = useMemo(
    () => (dirty ? changedConfigKeys(draft, seed, fieldsFor, forcedJson) : 'unreadable'),
    [dirty, draft, seed, fieldsFor, forcedJson],
  );
  const pendingFields: ReadonlySet<string> = changedKeys === 'unreadable' ? new Set() : changedKeys;
  // A half-picked pair is on screen but not on the node (`halfBound`).
  const pendingSlots = new Set<ActivityBindingSlot>();
  if (thisNode?.connectionIds === undefined) {
    if (pending?.connections?.source !== undefined) pendingSlots.add('sourceConnection');
    if (pending?.connections?.sink !== undefined) pendingSlots.add('sinkConnection');
    if (pending?.connections?.log !== undefined) pendingSlots.add('logConnection');
  }
  if (thisNode?.datasetIds === undefined) {
    if (pending?.datasets?.source !== undefined) pendingSlots.add('sourceDataset');
    if (pending?.datasets?.sink !== undefined) pendingSlots.add('sinkDataset');
  }
  const boundSlots = new Set<ActivityBindingSlot>();
  if (connectionId !== undefined) boundSlots.add('connection');
  if (thisNode?.connectionIds?.source !== undefined) boundSlots.add('sourceConnection');
  if (thisNode?.connectionIds?.sink !== undefined) boundSlots.add('sinkConnection');
  if (thisNode?.connectionIds?.log !== undefined) boundSlots.add('logConnection');
  // #1600 C1q — an inline source binds the source end as a saved one does.
  if (thisNode?.datasetIds?.source !== undefined || thisNode?.inlineDatasets !== undefined) {
    boundSlots.add('sourceDataset');
  }
  if (thisNode?.datasetIds?.sink !== undefined) boundSlots.add('sinkDataset');
  // #1600 OR41 C8c — a source dataset optional on the bound kind (Get metadata
  // on a file system) asks nothing of the Source tab while none is bound.
  if (datasetOptionalHere) boundSlots.add('sourceDataset');
  const refusalPaths =
    applyRefusal !== null && applyRefusal.message === error ? applyRefusal.paths : [];
  // #1600 OR41 C6c-1a — the log connection is asked for only while the log is
  // written to a folder (or one is bound), so otherwise it marks Settings
  // neither complete nor incomplete.
  const logConnectionAsked = editable['logTo'] === 'folder' || boundConnections?.log !== undefined;
  const statusTabs = logConnectionAsked
    ? typeTabs
    : typeTabs.map((t) => ({ ...t, bindings: t.bindings.filter((b) => b !== 'logConnection') }));
  const statuses = tabStatuses({
    nodeId,
    tabs: statusTabs,
    issues: attributed.map((issue) => issue.raw),
    applyIssues: refusalPaths,
    pendingFields,
    pendingSlots,
    config: editable,
    boundSlots,
  });
  const errorLead = refusalLead(typeTabs, refusalPaths, currentTab);

  function revert() {
    const seeded = seedNodeDraft(nodeType, editable, fields, draft.jsonMode);
    setDraft(seeded);
    setSeed(seeded);
    setError(null);
    clearAutoMapNotice();
  }

  /**
   * #1477 slice 5b — one connection slot's picker. The slot's refusal reason is
   * worked out once and given to both the picker and its ＋ New, so the gallery
   * disables exactly the kinds the picker does. Picking and creating bind the
   * same way.
   */
  function connectionPicker(
    label: string,
    value: string | undefined,
    accepted: readonly ConnectionKind[],
    side: ConnectionSlotSide,
    bind: (connectionId: string | undefined) => void,
  ) {
    const disabledReason = connectionSlotReason(
      accepted,
      activityModeTitle(nodeType, entry?.title ?? nodeType),
      side,
    );
    return (
      <ConnectionPicker
        label={label}
        value={value}
        connections={connections}
        disabledReason={disabledReason}
        onPick={bind}
        onEdit={
          onConnectionColumn === undefined
            ? undefined
            : (connectionId, opener) =>
                onConnectionColumn({ mode: 'edit', connectionId, disabledReason }, opener)
        }
        onNew={
          onConnectionColumn === undefined
            ? undefined
            : (opener) =>
                onConnectionColumn(
                  {
                    mode: 'new',
                    disabledReason,
                    // The activity can be deleted while the column is open.
                    bind: (connectionId) => {
                      if (!store.getState().nodes.some((n) => n.id === nodeId)) return false;
                      bind(connectionId);
                      return true;
                    },
                  },
                  opener,
                )
        }
      />
    );
  }

  /**
   * #1477 — one binding slot's controls. Each slot sits on exactly one tab (the
   * catalog says which), and carries its own overrides with it.
   */
  function bindingControls(slot: ActivityBindingSlot) {
    if (entry === undefined) return null;
    switch (slot) {
      case 'connection':
        return (
          <Fragment key={slot}>
            {connectionPicker('Connection', connectionId, entry.connectionKinds, 'single', (id) =>
              store.getState().setNodeConnection(nodeId, id),
            )}
            {thisNode?.connectionId !== undefined && (
              <ParamOverridesEditor
                legend="Connection overrides"
                noun="connection"
                resource={overrideResourceFor(
                  connections,
                  thisNode.connectionId,
                  connectionOverrideResource,
                )}
                value={thisNode.connectionParams}
                onChange={(next, key) =>
                  store.getState().setNodeParamOverrides(nodeId, 'connection', next, key)
                }
                picker={picker}
                place={(n, key, v) => ({
                  ...n,
                  connectionParams: { ...n.connectionParams, [key]: v },
                })}
              />
            )}
          </Fragment>
        );
      case 'sourceConnection':
        return (
          <Fragment key={slot}>
            {connectionPicker(
              'Source connection',
              boundConnections?.source,
              entry.connectionKinds,
              'source',
              (id) => store.getState().setNodeBindingEnd(nodeId, 'connections', 'source', id),
            )}
          </Fragment>
        );
      case 'logConnection': {
        // #1600 OR41 C6c-1a — the session log's own connection (ADF's
        // `logLocationSettings`), drawn before the Log folder it holds.
        const logKinds = entry.logConnectionKinds;
        return logKinds === undefined ? null : (
          <Fragment key={slot}>
            {connectionPicker('Log connection', boundConnections?.log, logKinds, 'log', (id) =>
              store.getState().setNodeBindingEnd(nodeId, 'connections', 'log', id),
            )}
          </Fragment>
        );
      }
      case 'sinkConnection':
        return sinkConnectionKinds === undefined ? null : (
          <Fragment key={slot}>
            {connectionPicker(
              'Sink connection',
              boundConnections?.sink,
              sinkConnectionKinds,
              'sink',
              (id) => store.getState().setNodeBindingEnd(nodeId, 'connections', 'sink', id),
            )}
          </Fragment>
        );
      case 'sourceDataset': {
        if (datasetKinds === undefined) return null;
        const saved = (
          <>
            {/* #1139 — the dataset ADDRESSES within those stores. Narrowed by the
                connection bound to the SAME end as well as by kind: slice 4a
                refuses a node/dataset connection disagreement at dispatch
                (`DATASET_CONNECTION_MISMATCH`), so an unnarrowed list would offer
                bindings that cannot run. */}
            <BindingSelect
              label="Source dataset"
              value={boundDatasets?.source}
              options={eligibleForBinding(
                datasets,
                (d) =>
                  datasetKinds.source.includes(d.kind) &&
                  (sourceConnectionId === undefined || d.connectionId === sourceConnectionId),
                boundDatasets?.source,
              ).map((d) => ({ id: d.id, label: datasetOptionLabel(d) }))}
              onPick={(id) => store.getState().setNodeBindingEnd(nodeId, 'datasets', 'source', id)}
            />
            <DatasetOverrides
              store={store}
              node={thisNode}
              side="source"
              datasets={datasets}
              picker={picker}
            />
          </>
        );
        return (
          <Fragment key={slot}>
            {/* #1600 C1q-b — a database source's Use Saved dataset · Table · Query. */}
            {thisNode === undefined ? (
              saved
            ) : (
              <InlineSourceEditor
                store={store}
                node={thisNode}
                sourceKinds={datasetKinds.source}
                connectionKind={sourceConnection?.kind}
                connectionId={sourceConnection?.id}
                picker={picker}
                saved={saved}
              />
            )}
          </Fragment>
        );
      }
      case 'sinkDataset':
        return datasetKinds?.sink === undefined ? null : (
          <Fragment key={slot}>
            <BindingSelect
              label="Sink dataset"
              value={boundDatasets?.sink}
              options={eligibleForBinding(
                datasets,
                (d) =>
                  (datasetKinds.sink ?? []).includes(d.kind) &&
                  (boundConnections?.sink === undefined ||
                    d.connectionId === boundConnections.sink),
                boundDatasets?.sink,
              ).map((d) => ({ id: d.id, label: datasetOptionLabel(d) }))}
              onPick={(id) => store.getState().setNodeBindingEnd(nodeId, 'datasets', 'sink', id)}
            />

            <DatasetOverrides
              store={store}
              node={thisNode}
              side="sink"
              datasets={datasets}
              picker={picker}
            />
          </Fragment>
        );
    }
  }

  /**
   * A type tab's body: its bindings, then its fields. In JSON mode the WHOLE
   * config is one document, so it is shown on the tab the author is on — and
   * only there, so one textarea is ever mounted.
   */
  function typeTabContent(t: (typeof typeTabs)[number]) {
    // On General (no config of its own) the JSON sits on the landing tab, so a
    // forced JSON editor is never mounted nowhere.
    const showConfig = editor.jsonMode
      ? t.key === (currentTab === 'general' ? landing : currentTab)
      : t.fields.length > 0 || t.bindings.length === 0;
    const holdsMapping = mappingField !== null && t.fields.some((f) => f === mappingField);
    // #1600 OR41 C6f-3b — a Partition option the bound source cannot be read by,
    // said on the Source tab while the author sets it (the draft's value, so it
    // answers the choice before Apply). Advice only: the copy refuses at run time.
    const partitionOptionInput = editor.inputs['partitionOption'];
    const partitionAdvisory =
      t.fields.some((f) => f.name === 'partitionOption') && typeof partitionOptionInput === 'string'
        ? partitionSourceAdvisory(partitionOptionInput, {
            connectionKind: sourceConnection?.kind,
            datasetKind: thisNode?.inlineDatasets?.source.kind ?? sourceDataset?.kind,
            datasetConfig: thisNode?.inlineDatasets?.source.config ?? sourceDataset?.config,
          })
        : null;
    const shownFields = applicableFieldNames(
      entry,
      t.fields.map((f) => f.name),
      fields ?? [],
      editor.inputs,
      editable,
      sourceConnection?.kind,
    );
    // #1600 OR41 C6c-1a — the log connection sits before the Log folder field,
    // drawn while the folder is. In JSON mode, or bound while the folder is not
    // drawn (Write to changed back to Run log), it is drawn with the tab's other
    // bindings instead, so it can always be seen and cleared.
    const logInline = !editor.jsonMode && shownFields.includes('logFolder');
    const topBindings = t.bindings.filter(
      (slot) =>
        slot !== 'logConnection' ||
        (!logInline && (editor.jsonMode || boundConnections?.log !== undefined)),
    );
    return (
      <>
        {topBindings.map((slot) => bindingControls(slot))}
        {t.bindings.length > 0 && (
          <>
            {/* On every tab holding a binding: a pair is half-picked from either end. */}
            {halfBound && (
              <Status className="contract-advisory">
                Both ends of a binding are needed — a half-bound pair is not saved.
              </Status>
            )}
            {/* A `copy` node that arrived by import or an API seed can carry a
                stray singular `connectionId`. The paired pickers cannot clear it,
                and `validateDoc` refuses the two together — so without this the
                doc would be unsaveable with no affordance to repair it. */}
            {(t.bindings.includes('sourceConnection') || t.bindings.includes('sinkConnection')) && (
              <>
                {paired && connectionId !== undefined && (
                  <p className="contract-advisory">
                    This node also carries a single-connection binding, which a paired activity may
                    not have.{' '}
                    <button
                      type="button"
                      onClick={() => store.getState().setNodeConnection(nodeId, undefined)}
                    >
                      Clear it
                    </button>
                  </p>
                )}
              </>
            )}
          </>
        )}
        {showConfig && (
          <ConfigEditor
            editor={editor}
            kindLabel={activityModeTitle(nodeType, entry?.title ?? nodeType)}
            className="contract-section"
            maxRows={10}
            advisory={null}
            picker={picker}
            choicesFor={choicesFor}
            emptyHint="No settings"
            fieldNames={shownFields}
            fieldBefore={(name) =>
              logInline && name === 'logFolder' ? bindingControls('logConnection') : undefined
            }
            fieldControl={(field, value, onChange) =>
              /* #1600 OR41 C10c — a Script's blocks as blocks, not a row table. */
              nodeType === SCRIPT_ACTIVITY_TYPE && field.name === 'blocks' ? (
                <ScriptBlocksEditor
                  field={field}
                  rows={isRowList(value) ? value : []}
                  onChange={onChange}
                  picker={picker}
                  dialect={sqlDialectOf(sourceConnection?.kind)}
                />
              ) : nodeType === COPY_ACTIVITY_TYPE &&
                field.name === 'keyColumns' &&
                typeof value === 'string' &&
                (mappedRows.length > 0 || value !== '') ? (
                /* #1768 — Key columns as a choice of the mapped sink columns. */
                <KeyColumnsChoice
                  field={field}
                  value={value}
                  mapped={mappedRows.map((r) => r.sink)}
                  onChange={onChange}
                />
              ) : undefined
            }
            optionsFor={(field) =>
              offeredFieldOptions(entry, field, sourceConnection?.kind, editor.inputs[field.name])
            }
            toolbar={false}
            fieldActions={(name) =>
              /* #1694 OR42 — Auto-map in the mapping list's own toolbar, beside
                 its Add, above the rows (ADF's *Import schemas*), and what its
                 warnings rest on behind its `?` rather than in a paragraph. */
              holdsMapping && name === mappingField?.name ? (
                <>
                  <button
                    type="button"
                    onClick={runAutoMap}
                    disabled={autoMapBlocked !== null}
                    aria-describedby={
                      autoMapBlocked === null
                        ? `${nodeId}-automap-about`
                        : `${nodeId}-automap-blocked ${nodeId}-automap-about`
                    }
                  >
                    Auto-map columns
                  </button>
                  <AboutHelp name="Auto-map columns" noteId={`${nodeId}-automap-about`}>
                    Maps each sink column to the source column of the same name. It and the warnings
                    below read each dataset&rsquo;s declared columns, which can be out of date; the
                    copy is checked against the store itself when it runs.
                  </AboutHelp>
                </>
              ) : undefined
            }
            fieldModeExtra={
              <>
                {partitionAdvisory !== null && (
                  <p className="contract-advisory" data-testid="partition-advisory">
                    {partitionAdvisory}
                  </p>
                )}
                {/* #1170 M8 slice 2 — Auto-map (§6.3) and §13's explicit *unmapped*
                 state, on the tab that holds the mapping. After the derived
                 controls, never inside them: that loop is the generic U7
                 renderer. A field-mode extra because it describes the FORM
                 draft, which the author is not editing in JSON mode. */}
                {holdsMapping && (
                  /* A declared column list is an authoring aid and can be stale, so
                   every line here is a warning and none of them is a refusal. The
                   gate reads the store's ACTUAL columns at dispatch. */
                  <div className="contract-section">
                    {autoMapBlocked !== null && (
                      <p id={`${nodeId}-automap-blocked`} className="page-hint">
                        {autoMapBlocked}
                      </p>
                    )}
                    {autoMapNotice !== null && (
                      <Status className="contract-advisory">{autoMapNotice}</Status>
                    )}
                    {/* NOT a live region, deliberately, though it sits beside one that is.
                  This is recomputed STATE rather than the outcome of a gesture, and
                  it changes on every keystroke in a mapping cell — announced, it
                  would talk over the author continuously and collide with the
                  notice above (#960's two-live-regions failure). It is plain
                  visible text, always present, read on demand. */}
                    {requiredUnwritten.length > 0 && (
                      <p className="contract-advisory">
                        The sink requires a value for{' '}
                        {requiredUnwritten.map((c) => c.name).join(', ')}, and nothing writes{' '}
                        {requiredUnwritten.length === 1 ? 'it' : 'them'} — the copy cannot succeed
                        until every one is mapped.
                      </p>
                    )}
                    {optionalUnwritten.length > 0 && (
                      <p className="contract-advisory">
                        Not copied: {optionalUnwritten.map((c) => c.name).join(', ')}.
                      </p>
                    )}
                    {sinkAdvisory !== null &&
                      sinkAdvisory.duplicateWrites.map((pair) => (
                        <p className="contract-advisory" key={`${pair.first}/${pair.second}`}>
                          {pair.first} and {pair.second} differ only by case, so both write the same
                          sink column — the store refuses that when the copy runs.
                        </p>
                      ))}
                    {sinkAdvisory !== null && sinkAdvisory.undeclared.length > 0 && (
                      <p className="contract-advisory">
                        {sinkAdvisory.undeclared.join(', ')}{' '}
                        {sinkAdvisory.undeclared.length === 1 ? 'is' : 'are'} not declared by the
                        sink dataset.
                      </p>
                    )}
                    {sourceAdvisory !== null && sourceAdvisory.unmapped.length > 0 && (
                      <p className="contract-advisory">
                        Not read from the source: {sourceAdvisory.unmapped.join(', ')}.
                      </p>
                    )}
                    {sourceAdvisory !== null && sourceAdvisory.missing.length > 0 && (
                      <p className="contract-advisory">
                        {sourceAdvisory.missing.join(', ')}{' '}
                        {sourceAdvisory.missing.length === 1 ? 'is' : 'are'} not declared by the
                        source dataset.
                      </p>
                    )}
                    {sourceAdvisory !== null && sourceAdvisory.ambiguous.length > 0 && (
                      <p className="contract-advisory">
                        {sourceAdvisory.ambiguous.join(', ')} match more than one source column
                        case-insensitively — name the column exactly.
                      </p>
                    )}
                  </div>
                )}
              </>
            }
          />
        )}
      </>
    );
  }

  /**
   * #1477 OR29 — the panel's one header row, pinned with the tab strip: what the
   * node is, and the acts on the whole node. The description is behind a `?`
   * (labels, not prose); the type id stays visible, as the one place it shows.
   *
   * #1694 OR42 — the draft's acts (JSON toggle, Revert, Apply) are compact and
   * show only on a tab that holds the draft: General writes straight to the
   * store (`NodeGeneral`), so there they would commit nothing. Apply stays an
   * explicit act on the config tabs — it runs the `configSchema` pre-check and
   * lands as one undo step; applying every keystroke would put half-typed
   * configs in the store and the undo stack, and JSON needs a commit anyway.
   * Another tab's unapplied edit shows as that tab's pending mark.
   */
  function header(configDraft: boolean) {
    const editActs = configDraft && currentTab !== 'general';
    return (
      <>
        <PanelHeader
          name={nodeName}
          type={nodeType}
          about={
            entry === undefined
              ? undefined
              : {
                  title: entry.title,
                  noteId: `${nodeId}-about`,
                  body: entry.description,
                  docsUrl: entry.docsUrl,
                  guidePath: activityHelpPath(nodeType),
                }
          }
        >
          {editActs && (
            <>
              {editor.canToggle && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={editor.jsonMode ? 'Edit as fields' : 'Edit as JSON'}
                  title={editor.jsonMode ? 'Edit as fields' : 'Edit as JSON'}
                  onClick={editor.toggleMode}
                >
                  {editor.jsonMode ? (
                    <FormRegular aria-hidden="true" />
                  ) : (
                    <BracesRegular aria-hidden="true" />
                  )}
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="Revert"
                onClick={revert}
                disabled={!dirty}
                title="Revert: discard the setting edits not yet applied, on every tab"
              >
                <ArrowResetRegular aria-hidden="true" />
              </button>
              {/* The name keeps "config": what it applies, and what the
                    notices and tests call it; the face is the short verb. */}
              <button
                type="button"
                className="primary"
                aria-label="Apply config"
                title="Apply config"
                onClick={apply}
              >
                Apply
              </button>
            </>
          )}
          {/* U21 — Duplicate acts on the node as SAVED into the store, not on
                  the unapplied draft: the copy carries the config Apply last
                  wrote. Ungated, like Delete — what #907 gated is the SAVE of an
                  archived pipeline, which the server refuses. */}
          <RowMoreMenu
            name={nodeName}
            label="More node actions"
            actions={[
              {
                label: 'Duplicate node',
                onSelect: () => store.getState().duplicateNode(nodeId),
              },
              /* #1694 OR42 — the node's own switch, as the canvas's right-click
                   Deactivate is the selection's: the General tab no longer
                   carries the state. Ungated, like Duplicate and Delete. */
              {
                label: nodeInactive ? 'Activate node' : 'Deactivate node',
                onSelect: () => {
                  // Read at the click, not at render: an undo while the menu
                  // was open must not turn Activate into a second Deactivate.
                  const st = store.getState();
                  const now = st.nodes.find((n) => n.id === nodeId);
                  if (now !== undefined) st.setNodesInactive([nodeId], !isInactive(now));
                },
              },
            ]}
            destructive={{
              label: 'Delete node',
              onSelect: () => store.getState().deleteNode(nodeId),
            }}
          />
        </PanelHeader>
        {/* Under the header, so Apply's refusal shows on every tab Apply is on. */}
        {editActs && error && (
          <p className="error property-panel__error" role="alert">
            {errorLead}
            {error}
          </p>
        )}
      </>
    );
  }

  // #953 — routed on `authorsCallBlob`, not on the type alone. `Node.call` is an
  // optional discriminant valid on a node of any type, so a doc carrying the
  // literal `type: 'call_pipeline'` (reachable by import or an API seed) used to
  // land on the generic form instead. `authorsCallBlob` is the shared reading of
  // what actually dispatches the node, so this cannot drift from the reducer.
  if (authorsCallBlob({ type: nodeType, call })) {
    return (
      <section className="property-panel" aria-label="Properties">
        <PanelTabs
          label="Activity properties"
          header={header(false)}
          selected={currentTab === 'general' ? 'general' : 'settings'}
          onSelect={chooseTab}
          tabs={[
            {
              key: 'general',
              label: 'General',
              status: tabStatusMark(statuses.get('general')),
              content: (
                // #1312 — policy: retry applies to a call, and a secure flag is
                // refused on one, which is explained only if the section is here.
                <NodeGeneral store={store} nodeId={nodeId} />
              ),
            },
            {
              key: 'settings',
              label: 'Settings',
              content: (
                <>
                  {/* `CallPanel` heads its own parts ("Call target", "Parameters")
                      and applies them itself ("Apply call"), so the header has no Apply, Revert or JSON toggle here, only its ⋯. */}
                  <CallPanel store={store} nodeId={nodeId} call={call} picker={picker} />
                </>
              ),
            },
          ]}
        />
        {/* #1393 — AFTER the fields, not above them: an issue arriving must not push
            the control being edited out from under the pointer. */}
        <SubjectIssues issues={ownIssues} listedElsewhere={policyElsewhere} />
      </section>
    );
  }

  return (
    <section className="property-panel" aria-label="Properties">
      {/* #852 / #1477 — ADF's split: how the activity RUNS (retry, timeout,
          secure input/output) under General, then what it DOES under the tabs
          its catalog entry declares. The node opens on its first type tab, where
          its required settings are. */}
      <PanelTabs
        label="Activity properties"
        header={header(true)}
        selected={currentTab}
        onSelect={chooseTab}
        tabs={[
          {
            key: 'general',
            label: 'General',
            status: tabStatusMark(statuses.get('general')),
            content: <NodeGeneral store={store} nodeId={nodeId} picker={picker} />,
          },
          ...typeTabs.map((t) => ({
            key: t.key,
            label: t.label,
            status: tabStatusMark(statuses.get(t.key)),
            content: typeTabContent(t),
          })),
        ]}
      />
      {/* #1393 — AFTER the fields, not above them: an issue arriving must not push
          the control being edited out from under the pointer. The Problems column
          beside the panel lists it too. */}
      <SubjectIssues issues={ownIssues} listedElsewhere={policyElsewhere} />
    </section>
  );
}

/** #1600 C12b — `config` without `keys`. */
function withoutKeys(
  config: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  if (keys.length === 0) return config;
  const out = { ...config };
  for (const k of keys) delete out[k];
  return out;
}
