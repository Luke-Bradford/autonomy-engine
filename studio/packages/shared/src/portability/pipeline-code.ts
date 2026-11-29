import { z } from 'zod';
import { getActivity } from '../catalog/registry.js';
import { lowerPipelineNodes, refreshFormerOutputs } from '../catalog/lower.js';
import { lowerRetiredTypes } from '../catalog/retired.js';
import { PipelineDraftBodySchema } from '../schemas/pipeline.js';
import { isPlainObject } from '../engine/functions.js';
import { jsonClone } from '../engine/json-clone.js';

/**
 * #1573 OR38 — the pipeline as JSON: the document the editor's Code view shows,
 * edits and applies back to the canvas (ADF's "Code" button).
 *
 * It is the editor's DRAFT, whole: what a Save would send minus its CAS basis
 * and the catalog stamp (`PipelineDraftBodySchema` without `catalogVersion`,
 * which the server stamps). Node positions are in it, so a canvas → JSON →
 * canvas trip is lossless.
 *
 * Unlike Export, it keeps each node's connection ids. Export nulls them because
 * the file is meant for another workspace; this document goes back into the
 * same draft, and nulling them would unbind every node on Apply. They are ids,
 * not secrets. A secure value is never in it: config holds a secret only as its
 * `{"$secret": "<name>"}` marker, and this document is that config as it is.
 *
 * Not here: the pipeline's `concurrency`. It lives on the pipeline row, which
 * a version (and so a Save) never writes.
 */
export const PipelineCodeDocSchema = PipelineDraftBodySchema.omit({
  catalogVersion: true,
}).strict();
export type PipelineCodeDoc = z.output<typeof PipelineCodeDocSchema>;

/** The document's keys, in the order the Code view prints them. */
const KEY_ORDER = [
  'description',
  'annotations',
  'params',
  'variables',
  'outputs',
  'nodes',
  'edges',
  'containers',
] as const satisfies readonly (keyof PipelineCodeDoc)[];

/** The draft fields the document is made of. */
export type PipelineCodeSource = Pick<PipelineCodeDoc, (typeof KEY_ORDER)[number]>;

/**
 * The Code view's text for a draft: formatted JSON, two-space indent, the
 * top-level keys in one fixed order. Everything below the top level keeps the
 * draft's own order, so a node reads as the form wrote it.
 */
export function pipelineCodeText(draft: PipelineCodeSource): string {
  const doc: Record<string, unknown> = {};
  for (const key of KEY_ORDER) doc[key] = draft[key];
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * #1573 S2 — a document in the shape the canvas holds it: a retired activity
 * type as its replacement, each activity's output contract seeded. The canvas
 * lowers a version as it opens it (`loadVersion`) and a document as it applies
 * it (`replaceDoc`), so a saved version is lowered the same way before it is
 * printed beside the draft; otherwise "Changes since vN" would list the
 * lowering as an edit nobody made. Copies: `doc` is not changed.
 */
export function lowerCodeSource<D extends PipelineCodeSource>(doc: D): PipelineCodeSource {
  const source: PipelineCodeSource = {
    description: doc.description,
    annotations: doc.annotations,
    params: doc.params,
    variables: doc.variables,
    outputs: doc.outputs,
    nodes: doc.nodes,
    edges: doc.edges,
    containers: doc.containers,
  };
  const lowered = lowerRetiredTypes(jsonClone(source));
  return { ...lowered, nodes: lowerPipelineNodes(refreshFormerOutputs(lowered.nodes)) };
}

/** One problem with the text, on the 1-based line it is about. */
export interface PipelineCodeIssue {
  line: number;
  message: string;
}

export type PipelineCodeParse =
  | { ok: true; doc: PipelineCodeDoc; lines: JsonPathLines }
  | { ok: false; issues: PipelineCodeIssue[]; lines: JsonPathLines | null };

/**
 * Read the Code view's text back into a document, or say what is wrong and on
 * which line.
 *
 * Three refusals, in order, each of which stops the text reaching the canvas:
 *  1. not JSON: the first syntax error, on its line;
 *  2. not the save's shape: every issue `PipelineCodeDocSchema` (the save
 *     body's own schema, strict at the top) raises, each on the line of the
 *     path it names; a field the schema does not know is refused rather than
 *     dropped, so nothing typed is silently lost;
 *  3. an activity type the catalog does not have, on that node's `type` line.
 *
 * The doc gate's own issues (a bad `${}`, a missing required field) are NOT
 * refusals here: the form lets a draft hold them too, and Problems lists them
 * after Apply as it does for any edit.
 */
export function parsePipelineCode(text: string): PipelineCodeParse {
  const scanned = scanJson(text);
  if (!scanned.ok) {
    return { ok: false, issues: [{ line: scanned.line, message: scanned.message }], lines: null };
  }
  const { lines } = scanned;
  const raw: unknown = JSON.parse(text);
  const parsed = PipelineCodeDocSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.flatMap((issue) =>
      // The strict top level reports every unknown key as one issue; each goes
      // on its own key's line.
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => ({
            line: lineOf(lines, [...issue.path, key]),
            message: `${pathText([...issue.path, key])}: not a field here`,
          }))
        : [
            {
              line: lineOf(lines, issue.path),
              message:
                issue.path.length === 0
                  ? issue.message
                  : `${pathText(issue.path)}: ${issue.message}`,
            },
          ],
    );
    return { ok: false, issues: sortIssues(issues), lines };
  }
  const issues: PipelineCodeIssue[] = [
    ...strippedKeys(raw, parsed.data, []).map((path) => ({
      line: lineOf(lines, path),
      message: `${pathText(path)}: not a field here`,
    })),
    ...parsed.data.nodes.flatMap((node, i) =>
      getActivity(node.type) === undefined
        ? [
            {
              line: lineOf(lines, ['nodes', i, 'type']),
              message: `nodes[${String(i)}].type: unknown activity type '${node.type}'`,
            },
          ]
        : [],
    ),
  ];
  if (issues.length > 0) return { ok: false, issues: sortIssues(issues), lines };
  return { ok: true, doc: parsed.data, lines };
}

function sortIssues(issues: PipelineCodeIssue[]): PipelineCodeIssue[] {
  return [...issues].sort((a, b) => a.line - b.line);
}

/** `nodes[2].config.path`, as an operator reads a path. */
function pathText(path: readonly PropertyKey[]): string {
  return path
    .map((seg, i) =>
      typeof seg === 'number' ? `[${String(seg)}]` : i === 0 ? String(seg) : `.${String(seg)}`,
    )
    .join('');
}

/**
 * The paths of keys in `raw` that the parse dropped: an object member the
 * schema does not declare. Walked side by side, so a key's presence is judged
 * against the object the schema actually produced at that place.
 */
function strippedKeys(raw: unknown, parsed: unknown, at: PropertyKey[]): PropertyKey[][] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((item, i) => strippedKeys(item, parsed[i], [...at, i]));
  }
  if (isPlainObject(raw) && isPlainObject(parsed)) {
    return Object.keys(raw).flatMap((key) =>
      Object.prototype.hasOwnProperty.call(parsed, key)
        ? strippedKeys(raw[key], parsed[key], [...at, key])
        : [[...at, key]],
    );
  }
  return [];
}

/**
 * Where each value of a JSON text starts: a path (as `pathKey` spells it) to
 * its 1-based line. An object member is placed on its KEY's line, an array
 * item on the line its value opens.
 */
export type JsonPathLines = ReadonlyMap<string, number>;

/** The map key for a path: JSON, so a key holding a `.` cannot collide. */
export function pathKey(path: readonly PropertyKey[]): string {
  return JSON.stringify(path.map((seg) => (typeof seg === 'number' ? seg : String(seg))));
}

/**
 * The line of the deepest part of `path` that the text has: an issue about a
 * missing key lands on the object that should hold it. Line 1 when nothing
 * matches.
 */
export function lineOf(lines: JsonPathLines, path: readonly PropertyKey[]): number {
  for (let n = path.length; n >= 0; n--) {
    const line = lines.get(pathKey(path.slice(0, n)));
    if (line !== undefined) return line;
  }
  return 1;
}

type Scan = { ok: true; lines: JsonPathLines } | { ok: false; line: number; message: string };

/**
 * A strict JSON reader (RFC 8259) that records where every value starts and,
 * on bad input, the line of the first fault. `JSON.parse` says where it failed
 * in words that differ by browser, and some name no position at all, so the
 * line is found here instead; `JSON.parse` still produces the value.
 */
export function scanJson(text: string): Scan {
  const lines = new Map<string, number>();
  let pos = 0;
  let line = 1;

  class Fault extends Error {}
  const fail = (what: string): never => {
    const found = pos >= text.length ? 'the end of the text' : JSON.stringify(text.charAt(pos));
    throw new Fault(`expected ${what}, found ${found}`);
  };
  const ws = (): void => {
    for (;;) {
      const c = text.charAt(pos);
      if (c === '\n') line++;
      else if (c !== ' ' && c !== '\t' && c !== '\r') return;
      pos++;
    }
  };
  const literal = (word: string): void => {
    if (!text.startsWith(word, pos)) fail('a value');
    pos += word.length;
  };
  const string = (): void => {
    if (text.charAt(pos) !== '"') fail('a string');
    pos++;
    for (;;) {
      if (pos >= text.length) fail('a closing quote');
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        pos++;
        return;
      }
      if (c < 0x20) fail('a closing quote (a line break must be written \\n)');
      if (c === 0x5c) {
        pos++;
        const e = text.charAt(pos);
        if (e === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(pos + 1, pos + 5))) fail('four hex digits');
          pos += 5;
        } else if ('"\\/bfnrt'.includes(e) && e !== '') pos++;
        else fail('an escape');
      } else pos++;
    }
  };
  const number = (): void => {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos, pos + 400));
    if (m === null) fail('a value');
    pos += m![0].length;
  };
  const value = (path: PropertyKey[], depth: number): void => {
    if (depth > 512) fail('less nesting');
    ws();
    if (!lines.has(pathKey(path))) lines.set(pathKey(path), line);
    const c = text.charAt(pos);
    if (c === '{') {
      pos++;
      ws();
      if (text.charAt(pos) === '}') {
        pos++;
        return;
      }
      for (;;) {
        ws();
        const keyLine = line;
        const start = pos;
        string();
        const key = JSON.parse(text.slice(start, pos)) as string;
        lines.set(pathKey([...path, key]), keyLine);
        ws();
        if (text.charAt(pos) !== ':') fail("':'");
        pos++;
        value([...path, key], depth + 1);
        ws();
        if (text.charAt(pos) === ',') {
          pos++;
          continue;
        }
        if (text.charAt(pos) === '}') {
          pos++;
          return;
        }
        fail("',' or '}'");
      }
    }
    if (c === '[') {
      pos++;
      ws();
      if (text.charAt(pos) === ']') {
        pos++;
        return;
      }
      for (let i = 0; ; i++) {
        value([...path, i], depth + 1);
        ws();
        if (text.charAt(pos) === ',') {
          pos++;
          continue;
        }
        if (text.charAt(pos) === ']') {
          pos++;
          return;
        }
        fail("',' or ']'");
      }
    }
    if (c === '"') string();
    else if (c === 't') literal('true');
    else if (c === 'f') literal('false');
    else if (c === 'n') literal('null');
    else number();
  };

  try {
    value([], 0);
    ws();
    if (pos < text.length) fail('the end of the text');
    return { ok: true, lines };
  } catch (e) {
    if (e instanceof Fault) return { ok: false, line, message: `Not JSON: ${e.message}` };
    throw e;
  }
}
