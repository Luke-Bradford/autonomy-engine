import type {
  Container,
  Edge,
  GlobalRead,
  Node,
  Output,
  Param,
  VariableDef,
} from '@autonomy-studio/shared';
import {
  descriptionIssues,
  policyIssues,
  saveDisabledReason,
  userPropertiesIssues,
  validateCanvas,
} from './canvasDoc';
import { nameIssues, propertyIssues } from './paramRules';

/**
 * #1411 OR20 — from this many activities the editor's validation waits for
 * edits to pause (`CHECK_SETTLE_MS`) instead of re-running after each one. A
 * check over the whole doc grows with its size; below this it is quick enough
 * to keep pace with typing, and the issues update as the operator types.
 */
export const SETTLED_CHECK_FROM = 50;
/** How long edits must pause before a big doc is checked again. */
export const CHECK_SETTLE_MS = 250;

/** The `useSettledValue` delay for the validation of a doc this size. */
export function checkSettleMs(nodeCount: number): number {
  return nodeCount >= SETTLED_CHECK_FROM ? CHECK_SETTLE_MS : 0;
}

/**
 * #1411 OR20 — the doc as the editor's validation reads it: every slice the
 * save body carries, plus the workspace's globals that `${globals.x}` reads are
 * checked against.
 */
export interface CheckedDoc {
  readonly nodes: Node[];
  readonly edges: Edge[];
  readonly containers: Container[];
  readonly params: Param[];
  readonly outputs: Output[];
  readonly variables: VariableDef[];
  readonly description: string;
  readonly annotations: string[];
  readonly globals: readonly GlobalRead[];
}

/**
 * The raw issues that NAME a node, edge or container, so the editor can attach
 * each to its subject. Three gates in one list: `validatePipelineDoc` (through
 * `validateCanvas`), and the write schema's node `policy`, `description` and
 * `userProperties` rules. `advisories`, when passed, collects the warnings the
 * same pass finds (a doc that saves but fails or skips at run).
 */
export function locatedIssues(
  doc: Pick<CheckedDoc, 'nodes' | 'edges' | 'containers' | 'params' | 'variables' | 'globals'>,
  advisories?: string[],
): string[] {
  return [
    ...validateCanvas(
      doc.nodes,
      doc.edges,
      doc.containers,
      doc.params,
      doc.variables,
      doc.globals,
      advisories,
    ),
    ...policyIssues(doc.nodes),
    ...descriptionIssues(doc.nodes),
    ...userPropertiesIssues(doc.nodes, doc.containers),
  ];
}

/** The issues that name no element: duplicate or empty names, and the
 * pipeline's own description and annotations. */
export function unlocatedIssues(
  doc: Pick<CheckedDoc, 'params' | 'outputs' | 'variables' | 'description' | 'annotations'>,
): string[] {
  return [
    ...nameIssues(doc.params, doc.outputs, doc.variables),
    ...propertyIssues(doc.description, doc.annotations),
  ];
}

/** Every issue that refuses Save, unrewritten. */
export function blockingIssues(doc: CheckedDoc): string[] {
  return [...locatedIssues(doc), ...unlocatedIssues(doc)];
}

/**
 * #1411 OR20 — the editor validates a DEFERRED copy of the doc
 * (`useDeferredValue`), so a keystroke on a 200-node pipeline paints before the
 * validation runs. In the moment between the two, Save is gated on the doc as
 * it was. This is the save's own check for that moment: when the checked doc is
 * not the live one, the live one is validated now, once, and an invalid doc is
 * refused with the button's own sentence rather than reaching the write
 * schema's parse.
 */
export function staleCheckRefusal(checked: CheckedDoc, live: CheckedDoc): string | null {
  if (checked === live) return null;
  return saveDisabledReason({
    saving: false,
    ready: true,
    issues: blockingIssues(live),
    previewing: null,
  });
}
