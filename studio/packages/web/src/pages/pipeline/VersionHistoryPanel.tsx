/**
 * U22 slice 1 — the version history list, and the bar that sits over a
 * read-only preview of one version (#903).
 *
 * Named `…Panel` so it cannot collide with `versionHistory.ts` beside it: on a
 * case-insensitive filesystem (the default on macOS, which is where this is
 * developed) `./VersionHistory` resolves to the pure module, and every export
 * arrives `undefined` with no build error. The same reason `externalWaits.ts`
 * sits beside `PendingCallbacks.tsx` rather than beside an `ExternalWaits.tsx`.
 *
 * Presentational only: every decision it renders (ordering, the head/current
 * marks, whether a restore is allowed and what the confirmation says) is made
 * in `versionHistory.ts`, where a unit test can reach it without React Flow.
 */
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { DismissRegular } from '@fluentui/react-icons';
import type { Pipeline } from '@autonomy-studio/shared';
import { defaultCompareWith, type VersionEntry } from './versionHistory';
import { messageOf } from '../../api/client';
import { copyName } from '../../api/pipelines';
import { When } from '../../lib/When';
import { RowMoreMenu, type RowMenuOrigin } from '../../lib/RowMoreMenu';
import { InlineNameForm } from '../../lib/form/InlineNameForm';
import { pipelinePath } from '../author/pipelinePath';
import { Status } from '../../shell/announcer';

interface VersionHistoryProps {
  entries: VersionEntry[];
  /** The version being previewed, or `null` while the editor is on screen. */
  previewing: number | null;
  /**
   * Why the rows and Close are inert, or `null` while they are live. Set while
   * a restore or a save is in flight: a row toggles the preview, and both
   * directions (leaving it, or switching to another version) remount the
   * editor under a response that is about to rebase the canvas. The REASON,
   * not a flag, so the tooltip names the request actually running — the same
   * sentence as the ⋯ menu's item.
   *
   * Required rather than defaulted to `null` — a caller that forgets it should
   * fail to compile, not silently get the unlocked behaviour.
   */
  locked: string | null;
  onPreview: (version: number) => void;
  /** The pipeline's name — a clone's default name starts from it. */
  pipelineName: string;
  /**
   * #1569 OR37 — "Clone vN as new pipeline": create a pipeline named `name`
   * whose first version is a copy of `version`, and resolve with it. NOT gated
   * on `locked`: it only reads a stored, immutable version and writes nothing
   * the editor holds.
   */
  onClone: (version: number, name: string) => Promise<Pipeline>;
  /**
   * #1573 OR38 S2 — "Compare with…": show `version` and `other` side by side
   * as JSON. `returnFocus` puts focus back on the row's ⋯ when that view
   * closes. Not gated on `locked`, for `onClone`'s reason: it only reads
   * stored, immutable versions.
   */
  onCompare: (version: number, other: number, returnFocus: () => void) => void;
  /** Close the column — the same act as the ⋯ menu's "Hide version history". */
  onClose: () => void;
}

function count(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * A version's shape in one line — what an operator picks between.
 *
 * Nodes and edges are always stated, including at zero (an empty version is a
 * real thing to have saved, and "0 nodes" is what says so). The other three are
 * stated only when present, so a doc with no containers does not carry three
 * zeroes past every row that does.
 */
function shapeSummary(e: VersionEntry): string {
  const parts = [count(e.nodeCount, 'node'), count(e.edgeCount, 'edge')];
  if (e.containerCount > 0) parts.push(count(e.containerCount, 'container'));
  if (e.paramCount > 0) parts.push(count(e.paramCount, 'parameter'));
  if (e.outputCount > 0) parts.push(count(e.outputCount, 'output'));
  return parts.join(' · ');
}

export function VersionHistoryPanel({
  entries,
  previewing,
  locked,
  onPreview,
  pipelineName,
  onClone,
  onCompare,
  onClose,
}: VersionHistoryProps) {
  /* #1475 OR27 — a column beside the editor, so it carries its own name and
     its own way out: the ⋯ menu that opened it is across the page. */
  return (
    <section
      className="version-history"
      id="version-history-panel"
      data-testid="version-history"
      aria-labelledby="version-history-heading"
    >
      <div className="version-history__header">
        <h2 id="version-history-heading">Version history</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close version history"
          title={locked ?? 'Close version history'}
          /* Closing leaves the preview, which would remount the editor under a
             restore that is about to rebase it — the menu item is dead then too. */
          disabled={locked !== null}
          onClick={onClose}
        >
          <DismissRegular aria-hidden="true" />
        </button>
      </div>
      {entries.length === 0 ? (
        <p className="page-hint">
          No versions yet — “Save version” mints the first one, and every save after it is kept.
        </p>
      ) : (
        <VersionList
          entries={entries}
          previewing={previewing}
          locked={locked}
          onPreview={onPreview}
          pipelineName={pipelineName}
          onClone={onClone}
          onCompare={onCompare}
        />
      )}
    </section>
  );
}

/** The clone being named: which version, the name typed so far, and the ⋯ to return focus to. */
interface CloneDraft {
  version: number;
  name: string;
  menu: RowMenuOrigin;
}

/** The comparison being picked: which version, the one chosen to set it beside, and the ⋯. */
interface CompareDraft {
  version: number;
  other: number;
  menu: RowMenuOrigin;
}

/** What the last clone did, shown under its row until the next clone or a Cancel. */
type CloneOutcome =
  | { version: number; ok: true; pipeline: Pipeline }
  | { version: number; ok: false; message: string };

function VersionList({
  entries,
  previewing,
  locked,
  onPreview,
  pipelineName,
  onClone,
  onCompare,
}: Omit<VersionHistoryProps, 'onClose'>) {
  const [draft, setDraft] = useState<CloneDraft | null>(null);
  const [comparing, setComparing] = useState<CompareDraft | null>(null);
  const [cloning, setCloning] = useState(false);
  const [outcome, setOutcome] = useState<CloneOutcome | null>(null);
  /* The in-flight guard a second click can read before React re-renders: a
     double submit would make two pipelines. */
  const inFlight = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);

  const cancel = () => {
    draft?.menu.find()?.focus();
    setDraft(null);
    setOutcome(null);
  };

  const submit = async () => {
    if (draft === null || inFlight.current || draft.name.trim() === '') return;
    const { version, name, menu } = draft;
    inFlight.current = true;
    setCloning(true);
    setOutcome(null);
    try {
      const pipeline = await onClone(version, name.trim());
      setOutcome({ version, ok: true, pipeline });
      setDraft(null);
      menu.find()?.focus();
    } catch (err) {
      /* The form stays open with the name as typed, so a refused name can be
         corrected rather than retyped. */
      setOutcome({
        version,
        ok: false,
        message: `Could not clone v${String(version)}: ${messageOf(err)}`,
      });
      nameInput.current?.focus();
    } finally {
      inFlight.current = false;
      setCloning(false);
    }
  };

  return (
    <ul className="version-history-list">
      {entries.map((e) => (
        <li key={e.id}>
          <div className="version-history-item__line">
            <button
              type="button"
              className={`version-history-row${e.version === previewing ? ' is-previewing' : ''}`}
              /* The pressed state is the honest role here: the row is a toggle
                 into a preview, not a navigation. */
              aria-pressed={e.version === previewing}
              disabled={locked !== null}
              title={locked ?? undefined}
              onClick={() => {
                onPreview(e.version);
              }}
            >
              <strong>v{e.version}</strong>
              {e.isHead && <span className="version-history-tag">Latest</span>}
              {/* Two different facts, and they part company the moment a
                 preview is open: `current` is what the EDITOR is based on. */}
              {e.isCurrent && <span className="version-history-tag">On the canvas</span>}
              {/* #979 — a THIRD fact, and the only one that describes what is
                 deployed: what a new `active`-bound trigger will resolve to. */}
              {e.isActive && <span className="version-history-tag is-active">Active</span>}
              <span className="version-history-when">
                <When ms={e.createdAt} />
              </span>
              <span className="version-history-shape">{shapeSummary(e)}</span>
              {e.authorId !== null && <span>Author: {e.authorId}</span>}
              {e.changeNote !== null && <span>Note: {e.changeNote}</span>}
            </button>
            {/* A sibling of the row, never inside it: a button cannot hold a button. */}
            <RowMoreMenu
              name={`v${String(e.version)}`}
              label={`Actions for v${String(e.version)}`}
              actions={[
                {
                  label: 'Compare with…',
                  // One version has nothing to be compared with.
                  disabled: entries.length < 2,
                  onSelect: (menu) => {
                    setDraft(null);
                    setComparing({
                      version: e.version,
                      other: defaultCompareWith(entries, e.version),
                      menu,
                    });
                  },
                },
                {
                  label: `Clone v${String(e.version)} as new pipeline…`,
                  disabled: cloning,
                  onSelect: (menu) => {
                    setOutcome(null);
                    setComparing(null);
                    setDraft({
                      version: e.version,
                      name: copyName(pipelineName, e.version),
                      menu,
                    });
                  },
                },
              ]}
            />
          </div>
          {comparing?.version === e.version && (
            <CompareForm
              draft={comparing}
              entries={entries}
              onChange={(other) => setComparing({ ...comparing, other })}
              onSubmit={() => {
                const { version, other, menu } = comparing;
                setComparing(null);
                onCompare(version, other, () => menu.find()?.focus());
              }}
              onCancel={() => {
                comparing.menu.find()?.focus();
                setComparing(null);
              }}
            />
          )}
          {draft?.version === e.version && (
            <InlineNameForm
              className="version-history-clone"
              label="New pipeline name"
              value={draft.name}
              busy={cloning}
              submitLabel="Clone"
              inputRef={nameInput}
              onChange={(name) => {
                setDraft({ ...draft, name });
              }}
              onSubmit={() => void submit()}
              onCancel={cancel}
            />
          )}
          {outcome?.version === e.version &&
            (outcome.ok ? (
              <Status className="version-history-clone-status">
                Cloned as{' '}
                <Link to={pipelinePath(outcome.pipeline.id)}>{outcome.pipeline.name}</Link>
              </Status>
            ) : (
              <p role="alert" className="version-history-clone-status error">
                {outcome.message}
              </p>
            ))}
        </li>
      ))}
    </ul>
  );
}

/** "Compare vN with [vM ▾]": the other version picked in place, as Clone's name is typed. */
function CompareForm({
  draft,
  entries,
  onChange,
  onSubmit,
  onCancel,
}: {
  draft: CompareDraft;
  entries: readonly VersionEntry[];
  onChange: (other: number) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const id = `compare-with-v${String(draft.version)}`;
  return (
    <form
      className="inline-name-form version-history-clone"
      onSubmit={(ev) => {
        ev.preventDefault();
        onSubmit();
      }}
    >
      <label htmlFor={id}>Compare v{draft.version} with</label>
      <select
        id={id}
        value={draft.other}
        // The row exists because the operator just asked to compare; focus
        // follows that ask, as it does into Clone's name.
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        onChange={(ev) => onChange(Number(ev.target.value))}
        onKeyDown={(ev) => {
          /* Escape cancels, as in Clone's name, and goes no further: the
             column around it is not closed by the same key. */
          if (ev.key === 'Escape') {
            ev.stopPropagation();
            onCancel();
          }
        }}
      >
        {entries
          .filter((e) => e.version !== draft.version)
          .map((e) => (
            <option key={e.id} value={e.version}>
              v{e.version}
            </option>
          ))}
      </select>
      <button type="submit" className="primary">
        Compare
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

interface VersionPreviewBarProps {
  version: number;
  /** Why this version cannot be restored, or `null` if it can. */
  refusal: string | null;
  restoring: boolean;
  /**
   * #979 — why this version cannot be PUBLISHED, or `null` if it can. Its own
   * prop rather than a shared `refusal`: the two acts are refused for entirely
   * different reasons and are routinely available one at a time (the head can
   * be published but not restored; an imported older version, the reverse).
   */
  publishRefusal: string | null;
  publishing: boolean;
  onPublish: () => void;
  onRestore: () => void;
  onBackToEditing: () => void;
}

/**
 * The bar over a read-only preview. It carries the ONLY route to a restore,
 * which is deliberate twice over: an operator should see a version before
 * replacing the head with it, and the preview is what unmounts the editor's
 * `FlowCanvas` — so the restore that follows remounts it, and the restored
 * node POSITIONS reach the screen. React Flow owns positions once a node id is
 * in its view array, so a domain position write into a live canvas would be
 * dropped and the restore would look half-applied.
 */
export function VersionPreviewBar({
  version,
  refusal,
  restoring,
  publishRefusal,
  publishing,
  onPublish,
  onRestore,
  onBackToEditing,
}: VersionPreviewBarProps) {
  // Both in-flight acts make the bar's own controls inert; only the RESTORE
  // rebases the canvas, which is why `previewLocked` upstream still keys on
  // `restoring` alone (publishing moves a pointer and touches no editor state).
  const busy = restoring || publishing;
  return (
    <div className="version-preview-bar" data-testid="version-preview-bar">
      <strong>Viewing v{version} — read-only</strong>
      {refusal !== null && <span className="version-preview-refusal">{refusal}</span>}
      <div className="form-actions">
        <button
          type="button"
          onClick={onBackToEditing}
          /* The restore rebases the canvas onto the version it is minting, and
             that is only safe into an editor that is not mounted. Leaving here
             mid-flight remounts one, and anything typed into it would be
             overwritten by the arriving response. */
          disabled={busy}
          title={busy ? 'Wait for the action in flight to finish.' : undefined}
        >
          Back to editing
        </button>
        <button
          type="button"
          onClick={onRestore}
          disabled={refusal !== null || busy}
          /* The reason is on screen already; naming it here too is what a
             screen reader gets instead of an unexplained disabled control. */
          title={refusal ?? undefined}
        >
          {restoring ? 'Restoring…' : `Restore v${version}`}
        </button>
        <button
          type="button"
          onClick={onPublish}
          disabled={publishRefusal !== null || busy}
          /* Unlike the restore refusal, this one is NOT printed in the bar: it
             is the ordinary state of nearly every version (git provenance is
             stamped only on an import), so showing it standingly would read as
             a permanent error banner.

             But `title` alone is not an accessible substitute for the restore
             refusal's on-screen sentence — a disabled control is skipped by
             much AT, and a tooltip needs a hover nobody on a keyboard can
             produce. So the reason is also carried in a visually-hidden element
             the button DESCRIBES itself by: hidden from the layout, present in
             the accessibility tree. */
          title={publishRefusal ?? undefined}
          aria-describedby={publishRefusal !== null ? 'publish-refusal' : undefined}
        >
          {publishing ? 'Publishing…' : `Publish v${version}`}
        </button>
        {publishRefusal !== null && (
          <span id="publish-refusal" className="visually-hidden">
            {publishRefusal}
          </span>
        )}
      </div>
    </div>
  );
}
