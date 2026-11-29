import { useDeferredValue, useMemo, useRef, useState, type UIEvent } from 'react';
import { useStore } from 'zustand';
import { DismissRegular } from '@fluentui/react-icons';
import {
  parsePipelineCode,
  pipelineCodeText,
  type PipelineCodeIssue,
} from '@autonomy-studio/shared';
import type { createCanvasStore } from './canvasStore';
import { codeFileName, codeSourceOf, codeViewIssues, versionCodeText } from './pipelineCode';
import { PipelineCodeDiff } from './PipelineCodeDiff';
import { downloadTextFile } from '../../api/download';

/** Where line `n` (1-based) starts and ends in `text`. */
function lineRange(text: string, n: number): [number, number] {
  let start = 0;
  for (let i = 1; i < n; i++) {
    const next = text.indexOf('\n', start);
    if (next < 0) break;
    start = next + 1;
  }
  const end = text.indexOf('\n', start);
  return [start, end < 0 ? text.length : end];
}

/**
 * #1573 OR38 — the Code view: the whole pipeline draft as JSON, beside the
 * canvas (ADF's "Code" button).
 *
 * The text starts as the draft and follows it while it is unedited. Once the
 * operator types, it is theirs until Apply or Reset; a canvas edit meanwhile
 * is named rather than typed over.
 *
 * Two kinds of finding, kept apart because only one stops Apply:
 *  - refusals: not JSON, not the save's shape, an unknown activity type
 *    (`parsePipelineCode`); the canvas cannot hold such a document;
 *  - the save check's issues (`codeViewIssues`): Apply takes them, as the form
 *    does, and Save stays held until they are fixed, as for any edit.
 * Both are listed by line, and their lines are marked in the gutter.
 *
 * "Changes since vN" swaps the editor for a side-by-side diff of the version
 * the draft is based on (`loaded`) against the text: the draft, or what is
 * typed while it is unapplied (#1573 S2).
 *
 * A textarea, so typing, selecting and the clipboard are the browser's own and
 * work from the keyboard. Tab indents; Escape, then Tab, leaves.
 */
export function PipelineCodeColumn({
  store,
  pipelineName,
  onClose,
}: {
  store: ReturnType<typeof createCanvasStore>;
  pipelineName: string;
  onClose: () => void;
}) {
  const description = useStore(store, (s) => s.description);
  const annotations = useStore(store, (s) => s.annotations);
  const params = useStore(store, (s) => s.params);
  const variables = useStore(store, (s) => s.variables);
  const outputs = useStore(store, (s) => s.outputs);
  const nodes = useStore(store, (s) => s.nodes);
  const edges = useStore(store, (s) => s.edges);
  const containers = useStore(store, (s) => s.containers);
  const globals = useStore(store, (s) => s.globals);
  const loaded = useStore(store, (s) => s.loaded);
  const [showChanges, setShowChanges] = useState(false);
  const savedText = useMemo(() => (loaded === null ? null : versionCodeText(loaded)), [loaded]);
  const draftText = useMemo(
    () =>
      pipelineCodeText(
        codeSourceOf({
          description,
          annotations,
          params,
          variables,
          outputs,
          nodes,
          edges,
          containers,
        }),
      ),
    [description, annotations, params, variables, outputs, nodes, edges, containers],
  );

  // While unedited (`null`) the text IS the draft, so it follows the canvas.
  // Once typed, it holds the draft text the typing started from (`base`) and
  // what is typed, until Apply or Reset.
  const [editing, setEditing] = useState<{ base: string; text: string } | null>(null);
  const text = editing?.text ?? draftText;
  const base = editing?.base ?? draftText;
  const edited = editing !== null;
  const setText = (next: string) => {
    setEditing(next === base ? null : { base, text: next });
  };
  const canvasMoved = edited && draftText !== base;

  const checked = useDeferredValue(text);
  const parsed = useMemo(() => parsePipelineCode(checked), [checked]);
  const refusals: PipelineCodeIssue[] = parsed.ok ? [] : parsed.issues;
  const gateIssues = useMemo(
    () => (parsed.ok ? codeViewIssues(parsed.doc, parsed.lines, globals) : []),
    [parsed, globals],
  );
  const stale = checked !== text;
  const canApply = parsed.ok && !stale;

  const [status, setStatus] = useState('');
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const escaped = useRef(false);

  const lineCount = text.split('\n').length;
  const refusedLines = new Set(refusals.map((i) => i.line));
  const issueLines = new Set(gateIssues.map((i) => i.line));

  const apply = () => {
    if (!parsed.ok || stale) return;
    const changed = store.getState().replaceDoc(parsed.doc);
    // The text now IS the draft, printed in the canvas's form.
    setEditing(null);
    setStatus(
      changed
        ? 'Applied to the canvas. Undo reverts it.'
        : 'Nothing to apply: the JSON matches the canvas.',
    );
  };

  const reset = () => {
    setEditing(null);
    setStatus('Reset to the canvas draft.');
  };

  const canCopy = typeof navigator !== 'undefined' && navigator.clipboard !== undefined;
  const copy = () => {
    void navigator.clipboard.writeText(text).then(
      () => setStatus('Copied the JSON.'),
      () => setStatus('Could not copy: the browser refused the clipboard.'),
    );
  };

  const goToLine = (line: number) => {
    const area = areaRef.current;
    if (area === null) return;
    const [start, end] = lineRange(text, line);
    area.focus();
    area.setSelectionRange(start, end);
    // Bring the line into view: a line's height times the lines above it.
    const lineHeight = area.scrollHeight / Math.max(1, lineCount);
    area.scrollTop = Math.max(0, (line - 3) * lineHeight);
  };

  const onScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (gutterRef.current !== null) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
  };

  return (
    <section
      className="version-history pipeline-code"
      data-testid="pipeline-code"
      aria-labelledby="pipeline-code-heading"
    >
      <div className="version-history__header">
        <h2 id="pipeline-code-heading">Code</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close code view"
          title="Close code view"
          onClick={onClose}
        >
          <DismissRegular aria-hidden="true" />
        </button>
      </div>
      <p className="page-hint" id="pipeline-code-help">
        The whole draft as JSON. Apply puts it on the canvas; Save still makes the version. Tab
        indents; press Esc, then Tab, to leave the editor. Concurrency is set on the pipeline, so it
        is not in here.
      </p>
      <div className="pipeline-code__modes">
        <button
          type="button"
          aria-pressed={showChanges && loaded !== null}
          disabled={loaded === null}
          title={
            loaded === null
              ? 'Nothing is saved yet, so there is no version to compare with'
              : showChanges
                ? 'Back to editing the JSON'
                : `Compare the JSON with v${String(loaded.version)}, side by side`
          }
          onClick={() => setShowChanges((on) => !on)}
        >
          {loaded === null ? 'Changes since saved' : `Changes since v${String(loaded.version)}`}
        </button>
      </div>
      {canvasMoved && (
        <p className="pipeline-code__note">
          The canvas changed since you started typing. Reset to see it; Apply replaces it.
        </p>
      )}
      {showChanges && loaded !== null && savedText !== null ? (
        <PipelineCodeDiff
          before={{ label: `v${String(loaded.version)}`, text: savedText }}
          after={{ label: edited ? 'Your JSON (not applied)' : 'Draft', text }}
        />
      ) : (
        <>
          <div className="pipeline-code__editor">
            <div className="pipeline-code__gutter" ref={gutterRef} aria-hidden="true">
              {Array.from({ length: lineCount }, (_, i) => {
                const n = i + 1;
                const mark = refusedLines.has(n)
                  ? 'refused'
                  : issueLines.has(n)
                    ? 'issue'
                    : undefined;
                return (
                  <div key={n} data-mark={mark}>
                    {mark !== undefined && <span className="pipeline-code__mark">!</span>}
                    {n}
                  </div>
                );
              })}
            </div>
            <textarea
              ref={areaRef}
              className="pipeline-code__text"
              aria-label="Pipeline JSON"
              aria-describedby="pipeline-code-help pipeline-code-summary"
              aria-invalid={refusals.length > 0}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              wrap="off"
              value={text}
              onScroll={onScroll}
              onChange={(e) => {
                setText(e.target.value);
                setStatus('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  escaped.current = true;
                  return;
                }
                if (e.key === 'Tab' && !escaped.current && !e.shiftKey) {
                  e.preventDefault();
                  const area = e.currentTarget;
                  const { selectionStart, selectionEnd } = area;
                  const next = `${text.slice(0, selectionStart)}  ${text.slice(selectionEnd)}`;
                  setText(next);
                  setStatus('');
                  requestAnimationFrame(() => {
                    area.setSelectionRange(selectionStart + 2, selectionStart + 2);
                  });
                  return;
                }
                escaped.current = false;
              }}
              onBlur={() => {
                escaped.current = false;
              }}
            />
          </div>
          <p id="pipeline-code-summary" className="pipeline-code__summary">
            {stale
              ? 'Checking…'
              : refusals.length > 0
                ? `${String(refusals.length)} problem${refusals.length === 1 ? '' : 's'} to fix before Apply.`
                : gateIssues.length > 0
                  ? `Valid JSON. ${String(gateIssues.length)} issue${gateIssues.length === 1 ? '' : 's'} will hold Save until fixed.`
                  : 'Valid JSON. Nothing holds Save.'}
          </p>
          {(refusals.length > 0 || gateIssues.length > 0) && (
            <ul className="pipeline-code__problems" aria-label="Code problems">
              {[
                ...refusals.map((i) => ({ ...i, kind: 'refused' as const })),
                ...gateIssues.map((i) => ({ ...i, kind: 'issue' as const })),
              ].map((issue, i) => (
                <li key={`${String(i)}-${issue.message}`} data-kind={issue.kind}>
                  <button type="button" className="subtle" onClick={() => goToLine(issue.line)}>
                    Line {issue.line}
                  </button>{' '}
                  <span>
                    {issue.kind === 'refused' ? 'Refused: ' : 'Holds Save: '}
                    {issue.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="pipeline-code__actions">
        <button
          type="button"
          className="primary"
          disabled={!canApply}
          title={
            canApply
              ? 'Put this JSON on the canvas, as one undoable edit'
              : 'Fix the problems listed first'
          }
          onClick={apply}
        >
          Apply
        </button>
        <button type="button" disabled={!edited} onClick={reset}>
          Reset
        </button>
        {canCopy && (
          <button type="button" onClick={copy}>
            Copy
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            downloadTextFile(codeFileName(pipelineName), text);
            setStatus('Downloaded the JSON.');
          }}
        >
          Download
        </button>
      </div>
      <p role="status" className="pipeline-code__status">
        {status}
      </p>
    </section>
  );
}
