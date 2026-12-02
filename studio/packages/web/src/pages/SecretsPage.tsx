import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { ApiError, messageOf } from '../api/client';
import {
  SecretRotateSchema,
  SecretWriteSchema,
  createSecret,
  deleteSecret,
  fetchSecretsPage,
  rotateSecret,
  type NamedSecret,
} from '../api/secrets';
import { PAGE_STALLED_LABEL, usePagedList } from '../hooks/usePagedList';
import { FormDrawer } from '../lib/form/FormDrawer';
import { Section } from '../lib/Section';
import { FORM_SECTION_HINTS } from '../lib/form/sectionHints';
import { RequiredMark } from '../lib/form/RequiredMark';
import { FieldError } from '../lib/form/FieldError';
import { FormErrors, LostSaveAlert } from '../lib/form/FormErrors';
import { nameCheck, useFieldValidation, type FieldErrors } from '../lib/form/fieldValidation';
import { couldNotSave, saveRefusal, schemaRefusal } from '../lib/form/saveErrors';
import { SecretInput } from '../lib/form/SecretInput';
import { useDrawerForm, type UnsavedChangesGuard } from '../lib/form/useDrawerForm';
import { payloadSignature } from './pipeline/configForm';
import { useConfirm } from '../lib/confirm/useConfirm';
import { useBusyAction } from '../hooks/useBusyAction';
import { useFocusAfterRemoval } from '../hooks/useFocusAfterRemoval';
import { RowMoreMenu, type RowMenuOrigin } from '../lib/RowMoreMenu';
import { When } from '../lib/When';
import { PageHeader } from '../lib/PageHeader';
import { pageHelpId } from '../lib/pageHelpId';
import { LabelledControl } from '../lib/LabelledControl';
import { OneLine } from '../lib/OneLine';
import { Skeleton } from '../lib/Skeleton';
import { Status } from '../shell/announcer';

/** `id === null` means creating; otherwise this form REPLACES that secret's
 *  value (#1061). The `id: string | null` discriminator is the shape
 *  `ConnectionsPage` and `TriggersPage` already use for create-vs-edit — a
 *  third shape here would only be a third thing to learn. */
type FormState = { id: string | null; name: string; secret: string };

function blankForm(): FormState {
  return { id: null, name: '', secret: '' };
}

/** Prefills the NAME only. A value is never prefilled because none can be read
 *  back — and unlike `ConnectionsPage`'s form, a blank value here does NOT mean
 *  "keep the existing one": rotation exists to change it, so `min(1)` makes
 *  blank a validation error rather than a silent no-op. */
function formForReplace(secret: NamedSecret): FormState {
  return { id: secret.id, name: secret.name, secret: '' };
}

/** #1396 — what Save would write, for the unsaved-changes guard. */
function savePayloadSignature(form: FormState): string {
  return payloadSignature([form.name, form.secret]);
}

/**
 * #1060 — Manage › Secrets: the front end of the standalone secret vault
 * (item 7 / S1). `/api/secrets` shipped with no caller anywhere in the web
 * package, which left a hole in a core path rather than a missing convenience:
 * `{ "$secret": "<name>" }` in a node's config resolves at dispatch against
 * exactly this table (`run/executor.ts` → `getSecretByName`), so an operator
 * could author a marker and had nowhere in the product to create the secret it
 * names.
 *
 * SECURITY — write-only, end to end. A value travels in one direction only.
 * The server has no route that returns one and `SecretPublicSchema` omits both
 * `ciphertext` and the opaque `ref`, so this page cannot display a secret even
 * if it tried; the list below renders a name and a date. That holds for
 * REPLACE (#1061) as much as for create: a rotation sends a new value and gets
 * back the same public projection, never the old one. Owner scoping is
 * entirely the server's (`ownerId` stamped from the principal on create,
 * `requireOwned` on every by-id route — replace and delete alike) — this page
 * never sends an owner, and the strict write bodies 400 a client that tries.
 *
 * Every load goes through `refresh`, which is LATEST-WINS. This page is where
 * that guard was first written; #1062 lifted it into `useGuardedLoad` once the
 * same race was found on Connections and Triggers, which had copied the shape
 * without it. The hook's docblock carries the full argument — in short, the New
 * secret button is not gated behind the list having arrived, so an operator can
 * create a secret while the MOUNT load is still in flight, and the mount load
 * would then land second and overwrite it with a list taken before the secret
 * existed.
 */
export function SecretsPage() {
  const [confirm, confirmDialog] = useConfirm();
  // #542 — the first page, then one more per "Load more", rather than a walk of
  // every page on mount. `refresh` re-reads the first page (after a create,
  // replace or delete) and drops the loaded tail: a mutation shifts the
  // sequence, so a fresh head glued to a stale tail could skip rows.
  const fetchPage = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => fetchSecretsPage(cursor, signal),
    [],
  );
  const {
    items: secrets,
    error: listError,
    busy,
    stalled,
    hasMore,
    loadMore,
    refresh,
  } = usePagedList(fetchPage);
  // #1470 — a removed row hands focus to its neighbour's ⋯, else to this.
  const createRef = useRef<HTMLButtonElement>(null);
  const { restoreFocus: removalFocus, removing: removingRow } = useFocusAfterRemoval(
    secrets,
    createRef,
  );
  /* One removal per row at a time, spanning the dialog and the request: with
     the delete in flight the row's ⋯ still works, and a second Delete would
     ask again and 404 into the banner over a delete that succeeded (#1470).
     `ConnectionsPage.onDelete` states the race. */
  const { run: runRemove } = useBusyAction();
  const [loadError, setLoadError] = useState<string | null>(null);
  const {
    form,
    setForm,
    openForm,
    seq: formSeq,
    lostSave,
    saveFailedFor,
    guard,
    openerRef,
    closeWhere,
    ...drawer
  } = useDrawerForm(savePayloadSignature);
  const onDelete = useCallback(
    (secret: NamedSecret, origin: RowMenuOrigin) =>
      runRemove(secret.id, async () => {
        // Deleting RETIRES the name, which is a different act from replacing the
        // value behind it (#1061 gave that its own route and button). What it
        // costs is the same either way, so the confirmation states it: every node
        // referencing the name breaks until a secret of that name exists again.
        const confirmed = await confirm({
          message:
            `Delete secret "${secret.name}"?\n\n` +
            `Any pipeline node referencing {"$secret":"${secret.name}"} will fail at ` +
            `dispatch until a secret of that name exists again.\n\n` +
            `To change its VALUE and keep the name, use Replace instead.`,
          confirmLabel: 'Delete',
          restoreFocus: removalFocus(origin),
        });
        if (!confirmed) return;
        const forget = removingRow(secret.id, origin);
        try {
          await deleteSecret(secret.id);
          closeWhere((open) => open.id === secret.id);
          setLoadError(null);
          refresh();
        } catch (err) {
          forget();
          setLoadError(`Could not delete “${secret.name}”: ${messageOf(err)}`);
        }
      }),
    [removalFocus, removingRow, runRemove, confirm, refresh, closeWhere],
  );

  return (
    <section aria-labelledby="secrets-heading" aria-describedby={pageHelpId('secrets-heading')}>
      <PageHeader title="Secrets" headingId="secrets-heading" help={FORM_SECTION_HINTS.secret.page}>
        <button
          ref={createRef}
          type="button"
          onClick={(e) => drawer.openFrom(e.currentTarget, () => openForm(blankForm()))}
        >
          New secret
        </button>
      </PageHeader>

      <LostSaveAlert message={lostSave} />
      {loadError && (
        <p role="alert" className="error">
          {loadError}
        </p>
      )}
      {listError !== null && (
        <p role="alert" className="error">
          {listError.scope === 'more'
            ? `Could not load more secrets: ${listError.message}`
            : `Could not load secrets: ${listError.message}`}
        </p>
      )}
      <Status as="span">{stalled ? PAGE_STALLED_LABEL : ''}</Status>

      {/* #1396 — the list and the form side by side; the form is a column, not
          an overlay, so the row actions stay reachable while it is open. */}
      {guard.routeHold}
      <div className={form ? 'drawer-layout-open' : undefined}>
        <div>
          {secrets === null && !loadError && listError === null && (
            <Skeleton label="Loading secrets…" shape="table" />
          )}

          {secrets !== null && secrets.length === 0 && (
            <p>No secrets yet. Add one to give a pipeline a credential to reference by name.</p>
          )}

          {secrets !== null && secrets.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Created</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {secrets.map((secret) => (
                  <tr key={secret.id}>
                    <td>
                      <OneLine as="code" title={secret.name}>
                        {secret.name}
                      </OneLine>
                    </td>
                    <td>
                      <When ms={secret.createdAt} />
                    </td>
                    <td>
                      {/* No confirmation dialog on Replace, deliberately. The form
                      IS the confirmation — it names its target in the heading,
                      shows the name read-only, and takes an explicit submit —
                      and a dialog over a form the operator has just filled in
                      is noise rather than a check. */}
                      <div className="row-actions">
                        <button
                          type="button"
                          onClick={(e) =>
                            drawer.openFrom(e.currentTarget, () => openForm(formForReplace(secret)))
                          }
                          aria-label={`Replace ${secret.name}`}
                        >
                          Replace
                        </button>
                        {/* #1397 — Replace is the row's one inline action; Delete
                            is in its menu, alone, so it is never one stray
                            click away. */}
                        <RowMoreMenu
                          name={secret.name}
                          actions={[]}
                          destructive={{
                            label: 'Delete',
                            onSelect: (origin) => void onDelete(secret, origin),
                          }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {/* Only while the server said there IS another page, so the end of the
              list is never confused with a list that stopped loading (#542). */}
          {hasMore && (
            <button type="button" onClick={loadMore} disabled={busy}>
              Load more secrets
            </button>
          )}
        </div>

        {form && (
          <SecretForm
            /* Keyed on the open counter, so an error from one draft never
               renders against the next (see `useDrawerForm`). */
            key={formSeq}
            form={form}
            onChange={setForm}
            guard={guard}
            returnFocusTo={openerRef}
            onClose={drawer.requestClose}
            onSaveFailed={saveFailedFor(formSeq)}
            onSaved={() => {
              drawer.closeIfLatest(formSeq);
              refresh();
            }}
          />
        )}
      </div>
      {confirmDialog}
    </section>
  );
}

/**
 * #1396 — what is wrong with a secret draft now, by field, in the form's order.
 * The name is checked only on a create (a replaced secret's name is read-only),
 * by the write schema's own rule, so the form never refuses what the server
 * accepts; an empty one gets the plain words every form uses.
 */
function secretChecks(form: FormState): FieldErrors {
  const out: Record<string, string> = {};
  if (form.id === null) {
    const empty = nameCheck(form.name);
    const parsed = SecretWriteSchema.shape.name.safeParse(form.name);
    if (empty.name !== undefined) out.name = empty.name;
    else if (!parsed.success) out.name = parsed.error.issues[0]?.message ?? 'Invalid name';
  }
  if (form.secret === '') out.secret = 'Enter a value.';
  return out;
}

function SecretForm({
  form,
  onChange,
  guard,
  returnFocusTo,
  onClose,
  onSaved,
  onSaveFailed,
}: {
  form: FormState;
  onChange: (next: FormState) => void;
  guard: UnsavedChangesGuard;
  returnFocusTo: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  /** #1438 — every failed save, for the page to show if this form has gone by then. */
  onSaveFailed?: (message: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const replacing = form.id !== null;

  const checks = useMemo(
    () => secretChecks({ id: form.id, name: form.name, secret: form.secret }),
    [form.id, form.name, form.secret],
  );
  /** The summary's names for the form's fields; a replaced secret's name is not one. */
  const labelOf = useCallback(
    (key: string) => {
      if (key === 'name') return replacing ? undefined : 'Name';
      return key === 'secret' ? 'Value' : undefined;
    },
    [replacing],
  );
  const validation = useFieldValidation(checks, labelOf);
  const nameErrorId = useId();
  const valueErrorId = useId();

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    // #1396 — every field that is wrong now is shown beside itself first.
    if (!validation.attempt()) return;

    // Two different bodies, and the SHARED schema for each — the rotate body
    // carries the value alone, because the route refuses a name (#1061: the
    // name is the lookup key every stored marker resolves through).
    //
    // `form.id` is what discriminates, not the parsed body: the rotate body has
    // no `name` to switch on, so narrowing the union by shape would be reading
    // the answer off the absence of a field.
    const { id } = form;
    const parsed =
      id === null
        ? SecretWriteSchema.safeParse({ name: form.name, secret: form.secret })
        : SecretRotateSchema.safeParse({ secret: form.secret });
    if (!parsed.success) {
      setError(schemaRefusal(parsed.error.issues, validation));
      return;
    }

    setSaving(true);
    try {
      await (id === null
        ? createSecret({ name: form.name, secret: parsed.data.secret })
        : rotateSecret(id, { secret: parsed.data.secret }));
      // `onSaved` closes this drawer, which drops the typed value with it. Not
      // a security control — the plaintext has already been in an input's
      // value and in the request body — but a form left populated invites
      // re-submitting the same credential under a second name by accident.
      // It does NOT reset the form through `onChange`: that writes the page's
      // ONE form state, and if the operator opened another secret's form while
      // this save was in flight, a reset here would blank THAT form (#1396).
      await onSaved();
    } catch (err) {
      // The server answers EVERY unique-constraint violation with one generic
      // sentence ("The request conflicts with existing data."), which on this
      // form is unactionable: the operator cannot tell that the collision is
      // the name, still less that it collided case-insensitively (#533:
      // `UNIQUE(owner_id, name COLLATE NOCASE)`). Name both here — this is the
      // single likeliest failure on first use of this page.
      //
      // `secrets` carries a second unique index, on `ref`, so a 409 is not
      // NECESSARILY the name. But `ref` is a server-minted nanoid, so a
      // collision there is not a state a client can provoke or realistically
      // reach; treating it as the name is the right call for a message, not an
      // oversight.
      //
      // The case clause ILLUSTRATES the rule by contrasting two spellings, which
      // only illustrates anything when the two spellings differ. On a name the
      // operator already typed in lower case it degrades to «“stripe-key” and
      // “stripe-key” are the same name» — redundant where it was meant to be
      // explanatory. State the rule without the example in that case; the rule
      // is what makes the conflict actionable, the example is only its garnish.
      const lowered = form.name.toLowerCase();
      const caseRule =
        form.name === lowered
          ? `Secret names ignore case.`
          : `Secret names ignore case, so “${form.name}” and “${lowered}” are the same name.`;
      // A rotation cannot conflict — its name is not moving — so this
      // explanation belongs to the create path only. It is the NAME's problem,
      // so it is shown beside the Name (#1396).
      if (!replacing && err instanceof ApiError && err.status === 409) {
        const taken =
          `A secret named “${form.name}” already exists. ${caseRule} ` +
          `Use Replace to change its value.`;
        validation.showRefusedFields({ name: taken });
        onSaveFailed?.(taken);
      } else {
        setError(saveRefusal(err, validation));
        onSaveFailed?.(couldNotSave(form.name, err));
      }
      setSaving(false);
    }
  }

  return (
    <FormDrawer
      title={replacing ? `Replace value for ${form.name}` : 'New secret'}
      formLabel="Secret form"
      className="connection-form"
      guard={guard}
      onRequestClose={onClose}
      onSubmit={(e) => void onSubmit(e)}
      busy={saving}
      returnFocusTo={returnFocusTo}
      validation={validation}
      status={<FormErrors validation={validation} message={error} />}
      actions={
        <>
          <button type="button" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? 'Saving…' : replacing ? 'Replace value' : 'Create secret'}
          </button>
        </>
      }
    >
      <Section heading="Basics" help={FORM_SECTION_HINTS.secret.basics}>
        <LabelledControl
          label={
            <>
              Name
              {/* A name that cannot change asks nothing of the operator. */}
              {!replacing && <RequiredMark />}
            </>
          }
        >
          {(id) => (
            <input
              id={id}
              type="text"
              value={form.name}
              onChange={(e) => onChange({ ...form, name: e.target.value })}
              placeholder="the name a node references, e.g. stripe-key"
              // Read-only rather than absent when replacing: the operator needs to
              // see WHICH secret is about to change, and the name genuinely cannot
              // move (the route 400s a rename), so an editable field would only
              // offer an error. Read-only, not disabled — a disabled input is
              // skipped by keyboard navigation and by some screen readers, and
              // this one is information worth reaching.
              readOnly={replacing}
              required
              {...validation.attrsFor('name', nameErrorId)}
            />
          )}
        </LabelledControl>
        <FieldError id={nameErrorId} message={validation.errorFor('name')} />
      </Section>

      <Section heading="Value" help={FORM_SECTION_HINTS.secret.value}>
        <SecretInput
          label={
            <span>
              Value
              <RequiredMark />
            </span>
          }
          value={form.secret}
          onChange={(secret) => onChange({ ...form, secret })}
          required
          field={validation.attrsFor('secret', valueErrorId)}
        />
        <FieldError id={valueErrorId} message={validation.errorFor('secret')} />
      </Section>
    </FormDrawer>
  );
}
