import { type Edge, type Node } from '@autonomy-studio/shared';
import { createCanvasStore } from './canvasStore';
import { DraftNumberField, type DraftNumberParse } from './DraftNumberField';
import { parseWholeNumber } from '../triggers/formFields';
import { SubjectIssues } from './SubjectIssues';
import { useSubjectIssues } from './issueContext';
import { branchConditionsOf, conditionLabel, declaredConditionsOf } from './ports';
import {
  completionSibling,
  conditionOf,
  edgeLabel,
  encodeCondition,
  isMaxBounces,
  OPERATIONAL_CONDITIONS,
  takenConditions,
  type EdgeCondition,
} from './edgeCondition';

/**
 * Editor for one edge's CONDITION (U6a) — the picker that replaced the pinned
 * three-value dropdown.
 *
 * It offers the four operational outcomes (`skipped` included: the engine has
 * routed it since #1 F1 and nothing ever refused it — only the canvas pin
 * stopped it being authorable) plus one option per business branch the edge's
 * SOURCE node declares. The branch list is `declaredBranchesOf`, the same SSOT
 * `validatePipelineDoc` reads, so every option offered is one a save accepts.
 *
 * Exported so the option rules can be tested without mounting the page and its
 * whole API surface — the same reason `NodePanel` is exported.
 */
export function EdgePanel({
  store,
  edge,
  nodes,
  edges,
}: {
  store: ReturnType<typeof createCanvasStore>;
  edge: Edge;
  nodes: Node[];
  edges: Edge[];
}) {
  const edgeIssues = useSubjectIssues('edge', edge.id);
  const current = conditionOf(edge);
  const currentValue = encodeCondition(current);
  /* U19 — the source is found ONCE and asked to declare itself ONCE, and both
     lists below come off that single answer. The panel needs two shapes of it:
     the branch `<optgroup>` needs `branchConditionsOf`'s tri-state (`null` must
     hide the group, not show it empty), and `offered` needs the whole set. Asked
     separately, an `EdgePanel` render scanned `nodes` twice and re-derived the
     source's branches twice, for one selected edge. */
  const source = nodes.find((n) => n.id === edge.from);
  const branchConditions = branchConditionsOf(source);
  const branches = branchConditions?.map((c) => conditionLabel(c)) ?? null;

  /* The SAME predicate the source ports are drawn from (`declaredConditionsOf`),
     not a second list assembled the same way. The `orphaned` disabled option
     below and the canvas's orphan PORT are one fact asked from two sides; built
     separately they would eventually disagree about which conditions a node
     offers. */
  const offered = declaredConditionsOf(source, branchConditions).map((c) => encodeCondition(c));

  /**
   * Conditions this edge cannot be retyped to — held by another edge between
   * the same two nodes, or (#1064) overlapping an outcome that pair already
   * routes on — each with the reason.
   *
   * `rewireEdge` refuses such a retype (it would mint a duplicate), and a
   * refusal the operator cannot see is a control that silently does nothing:
   * they pick `failure`, React re-renders from the unchanged store, and the
   * control snaps back with no explanation. Showing the choice DISABLED says the
   * same "no" before the click, and says why.
   */
  const taken = takenConditions(edges, edge);
  /* #1064 — this edge's `success`/`failure` partner, if the pair is a
     completion spelled as two edges. */
  const sibling = completionSibling(edges, edge);

  /**
   * The persisted condition is one this source no longer declares.
   *
   * Reachable without leaving the canvas: `declaredBranchesOf` reads a
   * `switch`'s `config.cases` LIVE, so editing that config in the node panel can
   * un-declare a branch an existing edge still uses. (Also via an API- or
   * git-imported doc.)
   *
   * As a `<select>` this was a DISABLED option, because a select whose `value`
   * matches no option silently renders the first one — a lie about what is
   * persisted. A radio group has no such fallback: nothing is checked, which is
   * already truthful. So the orphan is now STATED instead, as a sentence naming
   * the value, and no radio is offered for it — it is a fact about the doc, not
   * a choice. `validateCanvas` is already badging the doc as unsavable.
   */
  const orphaned = !offered.includes(currentValue);
  /* Per EDGE, like the radio group's own `name`: two panels on one page must
     not point their groups at the same note. */
  const orphanNoteId = `edge-outcome-orphan-${edge.id}`;

  return (
    <section className="property-panel" aria-label="Properties">
      <h2>{edge.back === true ? 'Back-edge' : 'Edge'}</h2>
      {edge.back === true && <BounceCapField store={store} edge={edge} />}
      {/**
       * U19 slice 2 — the outcome picker, retired as a `<select>`.
       *
       * The row's shape change is that an outcome is a PORT: you draw from the
       * one you mean, and you retype by dragging that end onto another. This is
       * the same set, in the same hues, rather than a generic dropdown over
       * condition strings — it mirrors the ports rather than competing with them,
       * and both come off `declaredConditionsOf`.
       *
       * It is not kept purely for symmetry. React Flow's handles are
       * `pointer-events`-driven with no `tabIndex`, so the canvas gesture has no
       * keyboard equivalent; deleting this control outright would leave NO way to
       * retype an edge without a pointer. A radio group is the keyboard-native
       * shape for "one of these" — arrow keys move within it, and the group is
       * one tab stop.
       */}
      {/* The orphan note is tied to the GROUP, not left as a loose sibling: with
          no radio checked, a screen-reader user tabbing in lands on an unchecked
          `success` and would otherwise get no hint that the edge holds a value
          this source no longer offers. The old `<select>` announced it for free,
          because it WAS the control's current value. */}
      <fieldset className="edge-outcomes" aria-describedby={orphaned ? orphanNoteId : undefined}>
        <legend>Fires on</legend>
        {orphaned && (
          <p className="edge-outcome-orphan" id={orphanNoteId}>
            {edgeLabel(edge)} — not offered by this source
          </p>
        )}
        {OPERATIONAL_CONDITIONS.map((on) => (
          <ConditionChoice
            key={on}
            store={store}
            edge={edge}
            condition={{ on }}
            label={on}
            taken={taken}
            checked={encodeCondition({ on }) === currentValue}
          />
        ))}
        {branches?.map((branch) => (
          <ConditionChoice
            key={`branch:${branch}`}
            store={store}
            edge={edge}
            condition={{ on: 'branch', branch }}
            label={branch}
            taken={taken}
            checked={encodeCondition({ on: 'branch', branch }) === currentValue}
          />
        ))}
      </fieldset>
      {sibling !== null && (
        <button type="button" onClick={() => store.getState().collapseToCompletion(edge.id)}>
          Replace both with one completion edge
        </button>
      )}
      <p className="edge-rewire-hint">
        Drag either end of this edge on the canvas to move it to another activity.
      </p>
      <button type="button" onClick={() => store.getState().deleteEdge(edge.id)}>
        Delete edge
      </button>
      {/* #1393 — AFTER the fields, not above them: an issue arriving must not push
          the control being edited out from under the pointer. The Problems column
          beside the panel lists it too. */}
      <SubjectIssues issues={edgeIssues} />
    </section>
  );
}

/**
 * U6e — a back-edge's BOUNCE CAP.
 *
 * The one number that decides whether an authored loop terminates, so it is
 * first in the panel rather than tucked under the condition picker.
 *
 * A `DraftNumberField` (#1315). The cap is REQUIRED: blank is refused, never
 * read as unset — a back-edge with no `maxBounces` is refused by the save gate,
 * and `Number('')` would have made clearing the box a silent cap of zero.
 */
function BounceCapField({
  store,
  edge,
}: {
  store: ReturnType<typeof createCanvasStore>;
  edge: Edge;
}) {
  /* An edge with NO cap renders EMPTY, not `DEFAULT_MAX_BOUNCES`.
     Showing `10` for an absent value was wrong twice over. It stated a cap the
     doc does not hold — a third answer for one undefined value, against the
     canvas label's `×?` and the aria-label's "no bounce cap declared" — and,
     because a blur equal to the stored text is a no-op, it made the field a
     DEAD END: the operator sees `10`, types `10`, and nothing is written, so
     the doc stays unsavable ("must declare maxBounces") and the only way out is
     to type some other number and then type 10 back. Reachable for exactly the
     imported / pre-#444 doc this feature keeps invoking. Empty is the honest
     rendering, and `parseBounceCap` already says a cap is required. */
  return (
    <DraftNumberField
      label="Bounce cap"
      stored={edge.maxBounces}
      parse={parseBounceCap}
      onCommit={(n) => store.getState().updateEdgeBounces(edge.id, n)}
      about={
        <>
          How many times this loop may repeat before the run fails as <code>capped</code>. Zero
          never bounces.
        </>
      }
    />
  );
}

/** A bounce cap: a whole number, 0 or more, and never blank. */
function parseBounceCap(raw: string): DraftNumberParse<number> {
  const parsed = parseWholeNumber(raw);
  if (parsed.ok && parsed.value !== undefined && isMaxBounces(parsed.value)) {
    return { ok: true, value: parsed.value };
  }
  return { ok: false, reason: 'A bounce cap must be a whole number, 0 or more' };
}

/** One condition option, disabled (with the reason) when it cannot be chosen. */
function ConditionChoice({
  store,
  edge,
  condition,
  label,
  taken,
  checked,
}: {
  store: ReturnType<typeof createCanvasStore>;
  edge: Edge;
  condition: EdgeCondition;
  label: string;
  taken: ReadonlyMap<string, string>;
  checked: boolean;
}) {
  const value = encodeCondition(condition);
  const reason = taken.get(value);
  const isTaken = reason !== undefined;
  return (
    <label /* The class suffix IS the outcome — the same `${on}` shape
         `edgeVariantClass` and `SourcePorts` use, and `palette.test.ts`
         now pins all three to one hue table. */
      className={`edge-outcome edge-outcome--${condition.on}`}
    >
      <input
        type="radio"
        /* One group per EDGE, not per panel: the name has to be unique on the
           page or a second panel's radios would join this group. */
        name={`edge-outcome-${edge.id}`}
        value={value}
        checked={checked}
        disabled={isTaken}
        onChange={() => {
          /* The endpoints do not move — this is the retype half of a rewire.
             Reading them off the edge (rather than passing them in) keeps the one
             seam that writes an edge's shape as the only writer. */
          store.getState().rewireEdge(edge.id, { from: edge.from, to: edge.to, condition });
        }}
      />
      <span className="edge-outcome-swatch" aria-hidden="true" />
      {isTaken ? `${label} — ${reason}` : label}
    </label>
  );
}
