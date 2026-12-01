import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionPublic } from '@autonomy-studio/shared';
import { writeAccessWarnings } from './canvasDoc';
import { locatedIssues, unlocatedIssues, type CheckedDoc } from './canvasIssues';
import { useBigDocDeferred } from './useBigDocDeferred';
import { issuesBySubject, readableIssue, sameAttribution } from './containerRules';
import { docUnchanged, type DocSnapshot } from './versionHistory';

/**
 * #1411 OR20 — the pipeline editor's validation: what blocks Save, what only
 * warns, and which element each issue belongs to. Moved out of
 * `PipelineCanvas` whole, with the history its comments carry; the editor
 * renders what this returns and refuses Save on `issues`.
 *
 * `doc` is the live doc as the store holds it. `serverCheck` is the last
 * Validate's server-only findings and the doc they describe, current only
 * while that doc is unchanged. `checkRef` lets a save see whether the deferred
 * check has caught up with the live doc (`staleCheckRefusal`).
 */
export function useCanvasIssues({
  doc,
  connections,
  serverCheck,
}: {
  doc: CheckedDoc;
  connections: readonly ConnectionPublic[];
  serverCheck: { doc: DocSnapshot; raw: string[] } | null;
}) {
  /**
   * #1411 OR20 — validation reads a DEFERRED copy of the doc. Every keystroke
   * used to re-run the whole of it (`validateCanvas` and the rules beside it)
   * inside the render that paints the keystroke, which on a 200-node pipeline
   * is the input lag. With `useDeferredValue` React paints the edit first,
   * against the last check's results, then re-runs the check in a background
   * render that the next keystroke interrupts rather than queues behind. The
   * memos below are keyed on this copy's fields, which keep their identity
   * while unchanged, so a param edit still re-runs only what reads params.
   *
   * A big doc (`SETTLED_CHECK_FROM`) is checked only once edits pause
   * (`useSettledValue`): deferred alone, the check still ran as one task after
   * each keystroke, and on a slow machine the next keystroke waited behind it.
   *
   * Both apply to a big doc only (`useBigDocDeferred`). Below that size the
   * check keeps pace with typing and runs in the edit's own render, so the
   * issues are never a step behind the doc the operator sees.
   *
   * In the moment the check is behind, Save is gated on the doc before the
   * edit; `saveWith` re-checks the live doc in exactly that case
   * (`staleCheckRefusal`).
   */
  const {
    nodes,
    edges,
    containers,
    params,
    outputs,
    variables,
    description,
    annotations,
    globals,
  } = doc;
  const liveDoc = useMemo<CheckedDoc>(
    () => ({
      nodes,
      edges,
      containers,
      params,
      outputs,
      variables,
      description,
      annotations,
      globals,
    }),
    [nodes, edges, containers, params, outputs, variables, description, annotations, globals],
  );
  const checked = useBigDocDeferred(liveDoc, nodes.length, true);
  const checkRef = useRef({ checked, live: liveDoc });
  useLayoutEffect(() => {
    checkRef.current = { checked, live: liveDoc };
  }, [checked, liveDoc]);

  // U16 — `loaded` LEAVES the dep list: `params` moved into the store, and it
  // was the last thing this memo read off the opened version.
  //
  // The two sources are concatenated rather than merged into `validateCanvas`,
  // because they mirror DIFFERENT server gates and only one of them is
  // `validatePipelineDoc`. `nameIssues` mirrors the write SCHEMA
  // (`ParamSchema.name.min(1)` + `refuseDuplicateNames`), which
  // `validatePipelineDoc` never runs — folding it in would break that function's
  // stated contract of being exactly the gate the server calls.
  //
  // #884 — the `validateCanvas` half goes through `readableIssue`, the
  // `nameIssues` half does NOT, and the asymmetry is checkable rather than a
  // judgement call: `nameIssues` messages contain no node or container id at all
  // (`param #1 has no name`, `duplicate param name 'x'`), so there is nothing for
  // the rewrite to do, while every id it WOULD find in one is a param name the
  // operator typed and must keep reading verbatim.
  //
  // Mapping happens here, at the render site, and not inside `validateCanvas` —
  // `ContainerPanel` reads those same strings structurally (see `readableIssue`).
  //
  // #863 — each id-bearing issue is rewritten ONCE and kept paired with its raw
  // string, because the raw form is what `issuesBySubject` attributes on (the
  // rewrite replaces the ids it reads). `nameIssues` names no element, so it is
  // never attributed and joins the full list only.
  //
  // #1669 — the warnings (a doc that saves but fails or skips at run) come out of
  // the same validation pass and are kept apart: they never refuse Save or Debug.
  // Unattributed, so a card and its panel show only the issues that block.
  const { nodes: vNodes, edges: vEdges, containers: vContainers } = checked;
  const { params: vParams, variables: vVariables, globals: vGlobals } = checked;
  const { outputs: vOutputs, description: vDescription, annotations: vAnnotations } = checked;
  const { located, warnings: advisoryWarnings } = useMemo(() => {
    const advisories: string[] = [];
    const rewrite = (raw: string) => ({
      raw,
      text: readableIssue(raw, vNodes, vEdges, vContainers),
    });
    // #1312 — the list of gates (`policyIssues`, a THIRD one, among them) is in
    // `locatedIssues`; every one names nodes, so all are rewritten.
    const graph = {
      nodes: vNodes,
      edges: vEdges,
      containers: vContainers,
      params: vParams,
      variables: vVariables,
      globals: vGlobals,
    };
    return {
      located: locatedIssues(graph, advisories).map(rewrite),
      warnings: advisories.map((raw) => readableIssue(raw, vNodes, vEdges, vContainers)),
    };
  }, [vNodes, vEdges, vContainers, vParams, vVariables, vGlobals]);
  // #1600 C1b — kept out of the memo above, so a connections refresh does not
  // re-run the whole validation for a warning that reads only the connections.
  const warnings = useMemo(
    () => [
      ...advisoryWarnings,
      ...writeAccessWarnings(vNodes, connections).map((raw) =>
        readableIssue(raw, vNodes, vEdges, vContainers),
      ),
    ],
    [advisoryWarnings, vNodes, vEdges, vContainers, connections],
  );
  const clientIssues = useMemo(
    () => [
      ...located.map((issue) => issue.text),
      ...unlocatedIssues({
        params: vParams,
        outputs: vOutputs,
        variables: vVariables,
        description: vDescription,
        annotations: vAnnotations,
      }),
    ],
    [located, vParams, vOutputs, vVariables, vDescription, vAnnotations],
  );
  // #1476 OR28 — what the last Validate found that the badges above cannot see
  // (the server's call-graph and debug-callee reads). Listed, attributed, and
  // refusing Save — as the server would — only while the doc is the one it
  // checked: by identity, as `docUnchanged` judges a save, so any edit (a node
  // drag included) retires it and the save's own 400 still stands behind that.
  // `globals` is not part of it: the window-focus refresh replaces that array
  // with the doc unchanged, and the server-only checks never read it.
  const serverCheckCurrent =
    serverCheck !== null &&
    docUnchanged(serverCheck.doc, {
      nodes,
      edges,
      containers,
      params,
      outputs,
      variables,
      description,
      annotations,
    });
  // #1411 OR20 — a Validate answered before a big doc's deferred check caught
  // up kept the issues that check did not list yet; once it lists one too, it
  // is shown once, from the badges.
  const serverLocated = useMemo(() => {
    if (!serverCheckCurrent) return [];
    const listed = new Set(located.map((issue) => issue.raw));
    return serverCheck.raw
      .filter((raw) => !listed.has(raw))
      .map((raw) => ({ raw, text: readableIssue(raw, nodes, edges, containers) }));
  }, [serverCheckCurrent, serverCheck, located, nodes, edges, containers]);
  const issues = useMemo(
    () =>
      serverLocated.length === 0
        ? clientIssues
        : [...clientIssues, ...serverLocated.map((issue) => issue.text)],
    [clientIssues, serverLocated],
  );
  const attribution = useMemo(
    () =>
      issuesBySubject(
        serverLocated.length === 0 ? located : [...located, ...serverLocated],
        nodes,
        edges,
        containers,
      ),
    [located, serverLocated, nodes, edges, containers],
  );
  // Held at a STABLE identity while its content is unchanged. `located` is
  // recomputed on every param keystroke, so without this each one would hand
  // the context a fresh map and re-render every box on the canvas for an edit
  // that attributed nothing new. State adjusted during render — React's
  // "information from previous renders" pattern — rather than a ref read.
  const [bySubject, setBySubject] = useState(attribution);
  if (bySubject !== attribution && !sameAttribution(bySubject, attribution)) {
    setBySubject(attribution);
  }
  return { located, warnings, clientIssues, issues, bySubject, checkRef };
}
