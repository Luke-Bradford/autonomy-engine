import {
  lineOf,
  lowerCodeSource,
  pathKey,
  pipelineCodeText,
  type GlobalRead,
  type JsonPathLines,
  type PipelineCodeDoc,
  type PipelineCodeIssue,
  type PipelineCodeSource,
} from '@autonomy-studio/shared';
import type { CanvasState } from './canvasStore';
import { validateCanvas } from './canvasDoc';
import { issueSubject } from './containerRules';
import { fileSlug } from '../../api/download';

/** #1573 OR38 — the file the Code view's Download writes: `<name>.pipeline.json`. */
export function codeFileName(pipelineName: string): string {
  return `${fileSlug(pipelineName) || 'pipeline'}.pipeline.json`;
}

/**
 * #1573 OR38 S2 — a saved version as the Code view prints it, in the shape the
 * canvas opens it in (`lowerCodeSource`), so it diffs against a draft opened
 * from it as unchanged.
 */
export function versionCodeText(v: PipelineCodeSource): string {
  return pipelineCodeText(lowerCodeSource(v));
}

/** #1573 OR38 — the canvas draft, as the Code view prints it. */
export function codeSourceOf(
  s: Pick<
    CanvasState,
    | 'description'
    | 'annotations'
    | 'params'
    | 'variables'
    | 'outputs'
    | 'nodes'
    | 'edges'
    | 'containers'
  >,
): PipelineCodeSource {
  return {
    description: s.description,
    annotations: s.annotations,
    params: s.params,
    variables: s.variables,
    outputs: s.outputs,
    nodes: s.nodes,
    edges: s.edges,
    containers: s.containers,
  };
}

/** The doc array each issue subject lives in. */
const SUBJECT_ARRAY = { node: 'nodes', container: 'containers', edge: 'edges' } as const;

/**
 * #1573 OR38 — the save gate's issues with a document the Code view parsed,
 * each on the line it is about. These do not stop Apply: the form lets a draft
 * hold them too, and Problems lists them after Apply. Shown in the Code view so
 * a fault typed there is seen there.
 *
 * The line comes from the issue's leading location (`issueSubject`, the reader
 * the canvas badges use): the activity, edge or container it names, then, where
 * the location goes on to name a field (`node.<id>.config.url: …`,
 * `node '<id>': policy.retry: …`), that field's line. A location naming a field
 * the node holds under `config` (`node.<id>.condition`) is looked for there too.
 */
export function codeViewIssues(
  doc: PipelineCodeDoc,
  lines: JsonPathLines,
  globals: readonly GlobalRead[],
): PipelineCodeIssue[] {
  const raw = validateCanvas(
    doc.nodes,
    doc.edges,
    doc.containers,
    doc.params,
    doc.variables,
    globals,
  );
  return raw
    .map((message) => ({ line: issueLine(message, doc, lines), message }))
    .sort((a, b) => a.line - b.line);
}

function issueLine(message: string, doc: PipelineCodeDoc, lines: JsonPathLines): number {
  const subject = issueSubject(message);
  if (subject === undefined) return 1;
  const array = SUBJECT_ARRAY[subject.kind];
  const index = (doc[array] as readonly { id: string }[]).findIndex((x) => x.id === subject.id);
  if (index < 0) return 1;
  const base = [array, index];
  const field = fieldPath(message, subject.id);
  if (field.length === 0) return lineOf(lines, base);
  const candidates = [
    [...base, ...field],
    [...base, 'config', ...field],
  ];
  // The candidate the text holds most of: its deepest present part wins.
  let best = lineOf(lines, base);
  let bestDepth = -1;
  for (const path of candidates) {
    for (let n = path.length; n > base.length; n--) {
      if (lines.has(pathKey(path.slice(0, n)))) {
        if (n > bestDepth) {
          bestDepth = n;
          best = lineOf(lines, path.slice(0, n));
        }
        break;
      }
    }
  }
  return best;
}

/**
 * The field a location names after the subject's id: `config.url` in
 * `node.<id>.config.url: …` and in `node '<id>': config.url: …`; empty when it
 * names none.
 */
function fieldPath(message: string, id: string): (string | number)[] {
  const after = (() => {
    const dotted = message.indexOf(`.${id}.`);
    if (dotted >= 0 && dotted < message.indexOf(':')) {
      return message.slice(dotted + id.length + 2);
    }
    const quoted = message.indexOf(`'${id}': `);
    return quoted >= 0 ? message.slice(quoted + id.length + 4) : '';
  })();
  const end = after.indexOf(':');
  if (end <= 0) return [];
  const location = after.slice(0, end);
  if (!/^[\w.[\]-]+$/.test(location)) return [];
  return location
    .split(/[.[\]]/)
    .filter((seg) => seg !== '')
    .map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
}
