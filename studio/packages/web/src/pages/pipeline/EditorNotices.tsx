import { TRIGGERS_STAY_DISABLED_NOTE } from '../../api/pipelines';
import { describeSaveConflict, saveAnywayLabel } from './versionHistory';

/**
 * #907 — an archived pipeline refuses every save, so the editor says it BEFORE
 * the work happens. Without this the first Save simply bounces with a 409,
 * after however long the operator spent editing.
 *
 * `role="alert"` and the `.notice-conflict` shape (not the transient `.notice`)
 * for the same reason the save-conflict notice uses them: this is a standing
 * FACT about the pipeline that must be acted on, not a message about the last
 * thing that happened — and it carries the act that resolves it.
 */
export function ArchivedNotice({
  unarchiving,
  error,
  onUnarchive,
}: {
  unarchiving: boolean;
  /** The last unarchive's failure, if it failed. */
  error: string | null;
  onUnarchive: () => void;
}) {
  return (
    <div className="notice-conflict" role="alert">
      {/* The trailing clause is the SHARED constant, not a second copy:
          the pipelines-list archive confirmation (#1058) states the same
          contract, and two hand-written copies would drift. */}
      {/* `title`: the strip draws this on one line and truncates it. */}
      <p
        title={`This pipeline is archived, so saving is refused. Unarchive it to edit again — ${TRIGGERS_STAY_DISABLED_NOTE}.`}
      >
        This pipeline is archived, so saving is refused. Unarchive it to edit again —{' '}
        {TRIGGERS_STAY_DISABLED_NOTE}.
      </p>
      {error !== null && <p title={`Unarchive failed: ${error}`}>Unarchive failed: {error}</p>}
      <div className="form-actions">
        <button type="button" onClick={onUnarchive} disabled={unarchiving}>
          {unarchiving ? 'Unarchiving…' : 'Unarchive pipeline'}
        </button>
      </div>
    </div>
  );
}

/**
 * #904 — a refused save. `role="alert"` because it is the ONE save outcome
 * that is not self-explanatory and that the operator must act on: unannounced,
 * the Save button simply appears to have done nothing. Distinct from the
 * `.notice` messages rather than folded into them, because this one carries the
 * two acts that resolve it.
 */
export function SaveConflictNotice({
  version,
  onPreview,
  previewLocked,
  previewReason,
  onSaveAnyway,
  saveReason,
}: {
  /** The version that landed first and refused this save. */
  version: number;
  onPreview: () => void;
  /**
   * The same lock every other route into the preview carries: this is a
   * fourth one, and the reported bug was precisely a route nobody had
   * enumerated.
   */
  previewLocked: boolean;
  /**
   * The NAMED reason, not a second hardcoded sentence: the preview is locked
   * by `restoring` too, and a fixed "Saving…" would be flatly wrong on that
   * arm — reachable, and walked by the e2e.
   */
  previewReason: string | null;
  onSaveAnyway: () => void;
  /**
   * EXACTLY the Save button's gate, from the same expression — not a second
   * one written to match. Two of its terms are load-bearing here.
   * `previewing`, because this writes the WORKING graph, which is not what is
   * on screen while a version is previewed, so the one route this notice
   * offers would otherwise mint a version of something the operator cannot
   * see. And `issues` (#1141), because this button used to be the ONE save
   * path that escaped the badge gate: an author who hit the 409, then edited
   * the doc into an invalid state, found Save dead and this one alive, and
   * clicking it threw a raw ZodError out of `PipelineVersionWriteSchema.parse`
   * before the request was even made. Refusing here is not a new refusal —
   * the write was always going to be refused; it is the refusal finally being
   * stated where the author can read it.
   *
   * It cannot dead-end them, and that is worth saying because it is the
   * obvious objection. A conflict is only ever set from the 409 branch, which
   * does not touch the store, so reaching this notice required a Save — which
   * required `issues` to be empty. Every issue on screen is therefore an edit
   * made since, and Undo (live: nothing is previewing or in flight) walks back
   * out.
   */
  saveReason: string | null;
}) {
  return (
    <div className="notice-conflict" role="alert">
      <p title={describeSaveConflict(version)}>{describeSaveConflict(version)}</p>
      <div className="form-actions">
        <button
          type="button"
          onClick={onPreview}
          disabled={previewLocked}
          title={previewReason ?? undefined}
        >
          {`Preview v${String(version)}`}
        </button>
        <button
          type="button"
          onClick={onSaveAnyway}
          disabled={saveReason !== null}
          title={saveReason ?? undefined}
        >
          {saveAnywayLabel(version)}
        </button>
      </div>
    </div>
  );
}
