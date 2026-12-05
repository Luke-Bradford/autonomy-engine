import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CONTAINER_KIND_LABELS,
  CONTAINER_CONFIG_FIELDS,
  CONTAINER_CONFIG_FIELD_NAMES,
  ContainerSchema,
  formatZodIssues,
  inactiveMarkAs,
  isInactive,
  isParallelForeach,
  type Container,
  type ContainerConfigField,
  type Edge,
  type Node,
  type Param,
  type VariableDef,
  type GlobalRead,
  type UserProperty,
} from '@autonomy-studio/shared';
import { ConfigFieldControl, type FieldPicker } from './ConfigFieldControl';
import { activityLabels } from './activityLabel';
import { CONTAINER_PALETTE } from './activityGroups';
import { useExpressionPicker } from './useExpressionPicker';
import {
  assembleConfig,
  deriveConfigFields,
  emptyControlValue,
  parseFieldInput,
  sameControlValue,
  seedFieldInputs,
  unrepresentableFields,
  type ConfigField,
  type FieldInput,
} from './configForm';
import { validateCanvas } from './canvasDoc';
import { containersWithUpdated, type GeneralPatch } from './canvasStore';
import { CONTAINER_EDIT_TONE, containerEditQuestion, containerLabels } from './containerRules';
import { Toolbar } from '../../lib/PageHeader';
import { PanelHeader } from './PanelHeader';
import { useConfirm } from '../../lib/confirm/useConfirm';
import { useSubjectIssues } from './issueContext';
import { SubjectIssues } from './SubjectIssues';
import { PanelTabs, type PanelTab } from './PanelTabs';
import { containerTabs } from './containerTabs';
import { GeneralBasics } from './NodeGeneral';
import { UserPropertiesSection } from './NodeUserProperties';
import { refusalLead, tabStatusMark } from './tabStatus';
import { fieldSpan } from './configForm';
import { FieldCell, FieldGrid } from '../../lib/form/FieldGrid';
import { focusField } from '../../lib/form/fieldValidation';

/**
 * U23 (#839) — the container config form.
 *
 * The half of a container's authoring that U6d left write-once. Creating a loop
 * captured only the fields a VALID doc requires (`exitWhen`, optionally
 * `maxRounds`), and nothing could be changed afterwards, so a typo'd exit
 * condition cost the whole container: `deleteContainer` and start again. That
 * was the only escape route, and it is a blunt one — deleting also takes the
 * container's incident edges with it.
 *
 * ## Reached by a BUTTON, not by selecting the box
 *
 * A container node is `selectable: false` and must stay so: React Flow writes
 * `pointer-events: all` on a selectable node's wrapper, and a container's
 * wrapper spans a REGION of the canvas, so the box would swallow every pane
 * click aimed between its children (mutation-proved by
 * `e2e/container-rendering.spec.ts`). The ⚙ on the box writes the selection
 * directly instead — the same opt-back-in the ✕ and the edge handles use.
 *
 * ## The fields are DERIVED, twice over
 *
 * The controls come from `deriveConfigFields(ContainerSchema)` — the same
 * schema→form engine `NodePanel` uses (U7) — so this panel restates neither the
 * field list nor their types, and inherits `assembleConfig`'s proven
 * preserve-every-unowned-key rule along with it.
 *
 * WHICH of those fields a given container may carry comes from
 * `CONTAINER_CONFIG_FIELDS`, exported from `engine/params.ts` beside the
 * refusals that are its authority. `ContainerSchema` is flat and has no opinion
 * on kind-legality — a `stage` with a `timeout` parses cleanly and is refused
 * only by `validateDoc` — so offering the schema's fields unfiltered would let
 * the panel author a doc the save gate then rejects.
 *
 * ## The expression flyout on `exitWhen` and `items` (#864)
 *
 * The two `${}` fields a container has get the same "Insert reference" flyout a
 * node's config does, through the same `ConfigFieldControl`. What differs is the
 * SITE: neither field is in any node's scope. A loop's `exitWhen` reads its OWN
 * children; a foreach's `items` reads the container's upstream and never its
 * body. `availableRefs` answers each from the `ScanScope` its validator builds.
 *
 * Only a field LEGAL for this kind gets one. An illegal carried field (below) is
 * a clear-only repair path, and a flyout there would invite the very value the
 * panel refuses.
 */
/**
 * Would this form display the same thing for both seeds? (U17)
 *
 * A shallow value compare per KEY, delegating the per-value question to
 * `sameControlValue`. It used to compare with `===` and say so — "total for
 * `seedFieldInputs`' return type … every value is a `string` or a `boolean`" —
 * which #1169 made false: an `objectList` seeds an ARRAY, and a fresh one every
 * render is never `===` the last. That is not a cosmetic staleness here but a
 * LOOP: this compare drives a set-state-during-render, so an always-different
 * answer re-seeds forever. `ContainerSchema` has no such field today, which is
 * exactly why the reasoning had to move rather than the behaviour.
 *
 * A differing key SET counts as different, which is the conservative answer: it
 * only happens when the kind's field list changed, and a re-seed is right then.
 */
function sameSeededInputs(a: Record<string, FieldInput>, b: Record<string, FieldInput>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => k in b && sameControlValue(a[k], b[k]));
}

/** #1600 C0e — the General tab's key: not a config tab, so not in `containerTabs`. */
const GENERAL_TAB = 'general';
const NO_USER_PROPERTIES: readonly UserProperty[] = [];

export function ContainerPanel({
  container,
  nodes,
  edges,
  containers,
  params,
  variables,
  globals,
  onApply,
  onGeneral,
  onUserProperties,
  onCopy,
  onDuplicate,
  focusRequest,
  onFocusDone,
}: {
  container: Container;
  nodes: Node[];
  edges: Edge[];
  containers: Container[];
  params: Param[];
  variables: VariableDef[];
  /** #844 GL3 — the workspace's global parameters, for the validator. */
  globals: GlobalRead[];
  onApply: (next: Container) => void;
  /** #1600 C0e — write the General tab's fields through (`setContainerGeneral`),
   * outside the config form's draft-and-Apply. */
  onGeneral: (patch: GeneralPatch) => void;
  /** #1673 — write the General tab's user properties through
   * (`setContainerUserProperties`). */
  onUserProperties: (rows: readonly UserProperty[], coalesceKey?: string) => void;
  /** #935 — put this container and its body on the canvas clipboard. */
  onCopy: () => void;
  /** U21 (#935) — copy this container and its body; the store owns every rule. */
  onDuplicate: () => void;
  /** #1613 — a field to open on and focus (Wrap in ▸ asks for Items / Exit when). */
  focusRequest?: string | undefined;
  /** #1613 — the request was taken; the owner clears it. */
  onFocusDone?: () => void;
}) {
  /* #863 — what the validator says is wrong with this container. */
  const ownIssues = useSubjectIssues('container', container.id);
  const label =
    containerLabels(containers).get(container.id) ?? CONTAINER_KIND_LABELS[container.kind];
  // #1413 — the palette's sentence for this kind. A kind the palette does not
  // list gets no `?` rather than an empty one.
  const paletteEntry = CONTAINER_PALETTE.find((e) => e.kind === container.kind);
  const kindDescription = paletteEntry?.description;
  const stored = container as unknown as Record<string, unknown>;

  // #864 — one picker per expression field, since each is its own site. Both
  // hooks run whatever the kind (hooks cannot be conditional); the one whose
  // field this kind does not carry is simply never handed to a control.
  const nodeNames = useMemo(() => activityLabels(nodes), [nodes]);
  const exitWhenPicker = useExpressionPicker(
    nodes,
    edges,
    containers,
    params,
    variables,
    globals,
    { kind: 'container', containerId: container.id, field: 'exitWhen' },
    nodeNames,
  );
  const itemsPicker = useExpressionPicker(
    nodes,
    edges,
    containers,
    params,
    variables,
    globals,
    { kind: 'container', containerId: container.id, field: 'items' },
    nodeNames,
  );
  const userPropertiesPicker = useExpressionPicker(
    nodes,
    edges,
    containers,
    params,
    variables,
    globals,
    { kind: 'container', containerId: container.id, field: 'userProperties' },
    nodeNames,
  );
  const pickers: Partial<Record<string, FieldPicker>> = {
    exitWhen: exitWhenPicker,
    items: itemsPicker,
  };

  /**
   * The controls to render: the fields legal for this kind, PLUS any illegal
   * one the container actually carries.
   *
   * That second half is a repair path, not a courtesy. A `stage` carrying a
   * `timeout` — reachable through the API or a git import, which is the same
   * population U6c and U6d keep designing for — is refused by `validateDoc`, so
   * the badge blocks the save citing a field the panel would not be showing.
   * With `kind` (correctly) not editable here, that is a dead end: the operator
   * can read what is wrong and has no control to fix it. Rendering the field
   * makes the existing "blank an optional control to drop the key" rule the
   * repair, with no new mechanism.
   */
  const fields = useMemo<ConfigField[]>(() => {
    const derived = deriveConfigFields(ContainerSchema) ?? [];
    const legal = CONTAINER_CONFIG_FIELDS[container.kind];
    const carried = CONTAINER_CONFIG_FIELD_NAMES.filter(
      (name) => !legal.includes(name) && stored[name] !== undefined,
    );
    const show = new Set<string>([...legal, ...carried]);
    return derived.filter((f) => show.has(f.name));
  }, [container.kind, stored]);

  /** The rendered fields that are NOT valid on this kind — see `fields`. */
  const illegal = fields
    .map((f) => f.name)
    .filter(
      (name) => !CONTAINER_CONFIG_FIELDS[container.kind].includes(name as ContainerConfigField),
    );

  /**
   * A stored value its control cannot represent — `exitWhen: 42` from a hand-
   * written doc, say.
   *
   * Applying then would corrupt it: the control seeds EMPTY, and an apply the
   * author believes changed one other field would drop or rewrite this one.
   * `NodePanel` escapes to a whole-config JSON editor in this case; a container
   * has no such editor, so the honest move is to say which field cannot be shown
   * and disable Apply. Deleting and re-creating the container remains the way
   * out, as it was for every container edit before this panel existed.
   */
  const unrenderable = unrepresentableFields(fields, stored);

  /**
   * Of those, the ones the SAVE GATE actually refuses — read from the validator
   * rather than inferred from the map.
   *
   * `illegal` means "no kind-legality rule permits this field here"; blocked
   * means "`validateDoc` emits an issue about it". Since #859 closed the last
   * hole (`stage` + `maxRounds`, illegal but unrefused) the two sets AGREE for
   * every kind/field pair, and this advisory now says "Saving is blocked" in
   * every case it can appear.
   *
   * The derivation is kept even so, and that is the point rather than a leftover.
   * It is what let #859 land as a three-line validator change with no edit here:
   * the panel tracked the refusal appearing without knowing it had. Inferring
   * `blocked` from the field map instead would restate the kind-legality rules a
   * second time, in a second place, with nothing holding the two together — the
   * exact drift `CONTAINER_CONFIG_FIELDS` was exported to prevent. It also stays
   * honest if a future field is added to the map ahead of its refusal.
   */
  const blocked = useMemo(() => {
    // Not computed when a stored value is unrenderable. That branch renders no
    // form at all, so the answer is unused — and `validateDoc` assumes its input
    // is schema-typed, so a doc carrying `exitWhen: 42` (exactly the population
    // `unrenderable` exists for) makes it THROW on `value.trim()` rather than
    // report an issue. Memoised because it re-runs the whole doc validator.
    if (unrenderable.length > 0 || illegal.length === 0) return new Set<string>();
    return new Set(
      validateCanvas(nodes, edges, containers, params, variables, globals)
        .filter((issue) => issue.includes(`container '${container.id}'`))
        .flatMap((issue) => illegal.filter((name) => issue.includes(name))),
    );
  }, [unrenderable, illegal, nodes, edges, containers, params, variables, globals, container.id]);

  /**
   * Seeded on mount, and re-seeded when the stored CONFIG changes (U17).
   *
   * This note used to say "seeded ONCE, per mount", and record a re-seed as
   * written-then-removed. That reasoning was right and is preserved below —
   * what changed is which fact the re-seed keys on.
   *
   * `NodePanel` pairs its seed with a render-phase re-seed when its `config`
   * prop changes. Doing the same HERE on the prop was wrong, because the two
   * differ in what a prop change MEANS: `NodePanel`'s subject is `node.config`,
   * which changes only when that config is replaced, whereas this panel's
   * subject is the whole `Container` — and the store's copy-on-write actions
   * replace that object for edits the operator did not make here at all
   * (`deleteNode` pruning a child out of it, #746). An identity-keyed re-seed
   * would silently discard an `exitWhen` they were half-way through typing.
   *
   * U17 then made "never re-seed" wrong too: an undo replaces the config of the
   * SAME container, which remounts nothing, so the form would go on showing the
   * value that was just undone.
   *
   * Both are satisfied by keying on the SEEDED VALUES — what this form would
   * display for the stored container — rather than on the container object.
   * That is the question the re-seed is actually asking ("would the form show
   * something different?"), and it answers it without a second opinion about
   * which fields count: a membership-only rewrite mints a new container whose
   * seeds are identical and re-seeds nothing, while an undo of a config edit
   * changes a seed and re-seeds. `BounceCapField`'s value-keyed shape, not
   * `NodePanel`'s identity-keyed one.
   *
   * The store's own `sameContainerConfig` is deliberately NOT reused here: it
   * compares a container FIELD FOR FIELD, `children` included, so it answers
   * "did this container change" — which is the question `updateContainer` needs
   * and the opposite of the one this panel needs.
   *
   * Switching to a DIFFERENT container is handled by `PropertyPanel`'s `key`,
   * which remounts — the same mechanism `EdgePanel` and `NodePanel` rely on, and
   * mutation-proved: removing the key alone leaves the draft carrying across.
   */
  const [inputs, setInputs] = useState(() => seedFieldInputs(fields, stored));
  const [error, setError] = useState<string | null>(null);
  const seeded = seedFieldInputs(fields, stored);
  const [syncedSeed, setSyncedSeed] = useState(seeded);
  if (!sameSeededInputs(syncedSeed, seeded)) {
    setSyncedSeed(seeded);
    setInputs(seeded);
    setError(null);
  }

  const [confirm, confirmDialog] = useConfirm();
  /** The open tab; `undefined` until the author picks one (the first is shown). */
  const [tabKey, setTabKey] = useState<string>();

  /**
   * #1477 OR29 — the legal fields on ADF-style tabs (`containerTabs`), in the
   * table's order. Every tab stays mounted (`PanelTabs`), and the drafts are
   * this panel's, so a tab switch loses nothing. A tab with an unapplied edit
   * gets the dock's `•`, and a refused Apply names the tab its field is on.
   * The choice is not lifted as a node's is: each kind has its own tabs.
   * The illegal carried fields are NOT on a tab: they are a repair the save may
   * be blocked on, so they stay in view whichever tab is open.
   */
  const legalFields = fields.filter((f) => !illegal.includes(f.name));
  const illegalFields = fields.filter((f) => illegal.includes(f.name));
  const tabs = containerTabs(
    container.kind,
    legalFields.map((f) => f.name),
  ).map((tab) => ({
    ...tab,
    fields: tab.fields.flatMap((name) => legalFields.filter((f) => f.name === name)),
  }));
  // #1600 C0e — General leads, as on an activity, and is the tab first shown.
  const currentTab = tabs.find((t) => t.key === tabKey)?.key ?? GENERAL_TAB;
  /* #1613 — a requested field is focused once its tab is the open one: the tab
     is switched during render (the derived-state pattern used for the seed
     below), and the effect after that render focuses the field. */
  const rootRef = useRef<HTMLElement>(null);
  const requestedTab =
    focusRequest === undefined
      ? undefined
      : tabs.find((t) => t.fields.some((f) => f.name === focusRequest))?.key;
  if (requestedTab !== undefined && tabKey !== requestedTab) setTabKey(requestedTab);
  useEffect(() => {
    if (focusRequest === undefined) return;
    if (rootRef.current !== null) focusField(rootRef.current, focusRequest);
    onFocusDone?.();
  }, [focusRequest, onFocusDone]);
  const leadFor = (paths: readonly (readonly PropertyKey[])[]) =>
    refusalLead(tabs, paths, currentTab);

  async function apply() {
    const assembled = assembleConfig(stored, fields, inputs);
    if (!assembled.ok) {
      // #1477 OR29 — the refused field may be on a tab the author is not looking at.
      const refused = fields.filter(
        (f) => !parseFieldInput(f, inputs[f.name] ?? emptyControlValue(f)).ok,
      );
      setError(leadFor(refused.map((f) => [f.name])) + assembled.message);
      return;
    }
    const next = assembled.config as unknown as Container;
    // The dead-field control is a REPAIR, and repair means clearing. Without
    // this, typing a new value into one is accepted, warns about nothing (the
    // consequence gate diffs the validator, which has no opinion on the one
    // reachable case) and mints the dead field into an immutable version — the
    // panel inviting an edit it exists to undo.
    const written = illegal.filter(
      (name) => (next as unknown as Record<string, unknown>)[name] !== undefined,
    );
    if (written.length > 0) {
      setError(
        `${written.join(', ')} ${written.length === 1 ? 'is' : 'are'} not valid on ` +
          `${label} — clear ${written.length === 1 ? 'it' : 'them'} rather than ` +
          'giving a value.',
      );
      return;
    }
    // A UX PRE-CHECK, never the gate — `NodePanel.schemaIssues`' posture and its
    // reason. The server parses the body first, so this only spares the author a
    // round-trip to a 400 they were going to get anyway.
    const check = ContainerSchema.safeParse(next);
    if (!check.success) {
      setError(
        leadFor(check.error.issues.map((i) => i.path)) + formatZodIssues(check.error.issues),
      );
      return;
    }
    // The same pre-hoc gate a membership edit goes through. An `exitWhen` edit
    // can introduce a reference its own children do not satisfy, which
    // `containerEditConsequence` catches by DIFFING the validator rather than by
    // any rule written here.
    const question = containerEditQuestion(
      { nodes, edges, containers, params, variables, globals },
      containersWithUpdated(containers, next),
      recovery(stored, next),
      `Apply these changes to ${label}?`,
    );
    // Synchronous when there is nothing to ask: the edit applies on the click.
    if (
      question !== null &&
      !(await confirm({
        message: question,
        confirmLabel: 'Apply changes',
        tone: CONTAINER_EDIT_TONE,
      }))
    ) {
      return;
    }
    setError(null);
    onApply(next);
    // Re-seeded from what was applied, so a value Apply normalises ("04" to 4)
    // leaves no unapplied mark behind when the stored value did not change.
    setInputs(seedFieldInputs(fields, next as unknown as Record<string, unknown>));
  }

  /** One field's cell. The parallel/sequential line sits under Batch count. */
  const cell = (field: ConfigField): ReactNode => (
    <FieldCell key={field.name} span={fieldSpan(field)} field={field.name}>
      <ConfigFieldControl
        field={field}
        value={inputs[field.name] ?? emptyControlValue(field)}
        onChange={(next) => setInputs((prev) => ({ ...prev, [field.name]: next }))}
        picker={illegal.includes(field.name) ? undefined : pickers[field.name]}
      />
      {container.kind === 'foreach' && field.name === 'batchCount' && (
        <ForeachModeHint
          container={container}
          field={field}
          input={inputs.batchCount ?? emptyControlValue(field)}
        />
      )}
    </FieldCell>
  );

  const generalTab: PanelTab<string> = {
    key: GENERAL_TAB,
    label: 'General',
    content: (
      <>
        <GeneralBasics
          owner="container"
          descriptionLabel="Container description"
          description={container.description ?? ''}
          onDescription={(description) => onGeneral({ description })}
          inactive={isInactive(container)}
          markAs={inactiveMarkAs(container)}
          onMarkAs={(markAs) => onGeneral({ markAs })}
        />
        {/* #1814 — a value's ƒx flyout, scoped as the save checks it. */}
        <UserPropertiesSection
          rows={container.userProperties ?? NO_USER_PROPERTIES}
          write={onUserProperties}
          pick={{
            picker: userPropertiesPicker,
            // Rows write through on every keystroke, so the stored doc holds
            // this position: the picker probes it in place.
            targetFor: (i) => ({
              place: (n) => n,
              placeContainer: (c, text) => ({
                ...c,
                userProperties: (c.userProperties ?? []).map((r, j) =>
                  j === i ? { ...r, value: text } : r,
                ),
              }),
              baseline: 'stored',
            }),
          }}
        />
      </>
    ),
  };
  const configTabs = tabs.map(({ key, fields: onTab, ...tab }): PanelTab<string> => {
    const pending = onTab.some(
      (f) =>
        !sameControlValue(
          inputs[f.name] ?? emptyControlValue(f),
          syncedSeed[f.name] ?? emptyControlValue(f),
        ),
    );
    return {
      key,
      label: tab.label,
      content: <FieldGrid className="field-stack">{onTab.map(cell)}</FieldGrid>,
      ...(pending && { status: tabStatusMark({ problems: 0, complete: false, pending }) }),
    };
  });

  return (
    /* A `<section className="property-panel">`, like every other top-level panel
       (`NodePanel`, `EdgePanel`, `PipelinePanel`) — NOT the bare fragment a
       section NESTED inside a panel returns (the old `ContainerSection`, #1597
       removed it); copied to a TOP-LEVEL panel the
       premise is false, and the children would land as separate items of
       `.canvas-grid` instead of inside the panel card. Everything scoped to
       `.property-panel` — the card itself, the label/control flex column, the
       input styling — would silently stop applying, and the `Properties`
       landmark four other specs address the panel by would vanish.
       A named `section`, so a `region`: an `aside` nested in `main` is no
       top-level landmark (#1594 OR40 S5). */
    <section ref={rootRef} className="property-panel" aria-label="Properties">
      {confirmDialog}
      {/* #1694 OR42 — the activity panel's header row: the name, the kind id,
          and the palette's sentence behind a `?` (#1413), not a paragraph. */}
      <PanelHeader
        name={label}
        type={container.kind}
        about={
          kindDescription === undefined
            ? undefined
            : {
                title: CONTAINER_KIND_LABELS[container.kind],
                noteId: `${container.id}-about`,
                body: kindDescription,
                docsUrl: paletteEntry?.docsUrl,
              }
        }
      />
      <p className="page-hint">
        {container.children.length} {container.children.length === 1 ? 'activity' : 'activities'}{' '}
        inside.
      </p>

      {unrenderable.length > 0 ? (
        <p className="error" role="alert">
          {unrenderable.join(', ')} {unrenderable.length === 1 ? 'holds a value' : 'hold values'}{' '}
          this form cannot show, so editing is disabled — applying would overwrite{' '}
          {unrenderable.length === 1 ? 'it' : 'them'}. Delete and re-create this container to author
          it again.
        </p>
      ) : (
        <>
          <PanelTabs
            label="Container properties"
            tabs={[generalTab, ...configTabs]}
            selected={currentTab}
            onSelect={setTabKey}
          />
          <div className="contract-section">
            {illegal.length > 0 && (
              <>
                <FieldGrid className="field-stack">{illegalFields.map(cell)}</FieldGrid>
                <p className="contract-advisory">
                  {illegal.join(', ')} {illegal.length === 1 ? 'is' : 'are'} not valid on {label}{' '}
                  and {illegal.length === 1 ? 'does' : 'do'} nothing.{' '}
                  {illegal.some((name) => blocked.has(name))
                    ? 'Saving is blocked until cleared.'
                    : 'Clearing is the only edit allowed here.'}
                </p>
              </>
            )}
            {error !== null && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <Toolbar align="start">
              <button type="button" onClick={() => void apply()}>
                Apply container settings
              </button>
            </Toolbar>
          </div>
        </>
      )}
      {/* U21 (#935). Outside the form on purpose: both copy the container as
          STORED, not the unapplied drafts above — the same rule as `Duplicate
          node` — and a container this form cannot render is still one a verbatim
          copy can carry. Copy is ⌘C's mouse path, for a paste elsewhere. */}
      <Toolbar align="start">
        <button type="button" onClick={onCopy}>
          Copy container
        </button>
        <button type="button" onClick={onDuplicate}>
          Duplicate container
        </button>
        {/* #1694 OR42 — switched off and on here, beside the container's other
          acts, not by a select on the General tab (ADF's Deactivate). Writes
          through, as the General tab does, outside the form's Apply. */}
        <button type="button" onClick={() => onGeneral({ inactive: !isInactive(container) })}>
          {isInactive(container) ? 'Activate container' : 'Deactivate container'}
        </button>
      </Toolbar>
      {/* #1393 — AFTER the fields, not above them: an issue arriving must not push
          the control being edited out from under the pointer. The Problems column
          beside the panel lists it too. */}
      <SubjectIssues issues={ownIssues} />
    </section>
  );
}

/**
 * How to undo this edit, for the confirmation that may warn about it.
 *
 * `consequenceMessage` takes the recovery sentence as a PARAMETER because the
 * way back out differs per edit, and U6d's sharpest review finding was a
 * hard-coded one that did not recover. For a config edit the way back is the
 * previous value, so the sentence names it — and names the FIELDS that changed,
 * because an apply can carry several at once and "restore the previous values"
 * would leave the operator guessing which.
 */
function recovery(before: Record<string, unknown>, after: Container): string {
  const changed = CONTAINER_CONFIG_FIELD_NAMES.filter(
    (name) => before[name] !== (after as unknown as Record<string, unknown>)[name],
  );
  if (changed.length === 0) return 'You can undo it by re-applying the previous settings.';
  const parts = changed.map((name) => {
    const was = before[name];
    return was === undefined
      ? `clearing ${name}`
      : `setting ${name} back to ${JSON.stringify(was)}`;
  });
  return `You can undo it by ${parts.join(' and ')}.`;
}

/**
 * #1420 OR26 — what the typed `batchCount` MEANS. The field is a number, but the
 * choice an author is making is sequential vs parallel, and absent vs `1` vs `2`
 * read alike in a text box. The text is read by the SAME parser Apply uses, then
 * judged by the schema's bounds and the engine's `isParallelForeach`, so the line
 * cannot claim a mode for a value Apply would store differently. A value Apply
 * refuses claims neither mode: Apply says why.
 */
function ForeachModeHint({
  container,
  field,
  input,
}: {
  container: Container;
  field: ConfigField;
  input: FieldInput;
}) {
  const typed = parseFieldInput(field, input);
  if (!typed.ok) return null;
  const parsed = ContainerSchema.shape.batchCount.safeParse(typed.omit ? undefined : typed.value);
  if (!parsed.success) return null;
  const n = parsed.data;
  return (
    <p className="page-hint">
      {isParallelForeach({ ...container, batchCount: n }) ? `Parallel (${n})` : 'Sequential'}
    </p>
  );
}
