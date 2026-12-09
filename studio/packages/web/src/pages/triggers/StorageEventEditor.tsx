import { useCallback, useId } from 'react';
import { CONNECTION_KIND_LABELS, STORAGE_EVENT_POLL_SECONDS } from '@autonomy-studio/shared';
import { listConnections } from '../../api/connections';
import { usePolledResource } from '../../hooks/usePolledResource';
import { LabelledControl } from '../../lib/LabelledControl';
import { FieldError } from '../../lib/form/FieldError';
import { RequiredMark } from '../../lib/form/RequiredMark';
import { editorFields, type FieldSlots } from './editorFields';
import { isWatchable, type StorageEventFormState } from './storageEventForm';
import { Status } from '../../shell/announcer';

/**
 * #1408 OR17 — the storage-event watch: the connection and folder to watch,
 * the file names that count, and how often to look. The connection list is
 * read once when the editor opens; only file system, S3 and Azure Blob
 * connections are offered, the kinds the server accepts.
 */
export function StorageEventEditor({
  value,
  onChange,
  validation,
}: {
  value: StorageEventFormState;
  onChange: (next: StorageEventFormState) => void;
  /** The trigger form's validation: each control is a `storageEvent.<path>` field of it. */
  validation: FieldSlots;
}) {
  const f = editorFields(validation, useId(), 'storageEvent');
  const set = (patch: Partial<StorageEventFormState>) => onChange({ ...value, ...patch });
  const fetchConnections = useCallback((signal: AbortSignal) => listConnections(signal), []);
  const connections = usePolledResource(fetchConnections);
  const watchable = (connections.data ?? []).filter(isWatchable);
  // A stored watch on a connection that is gone, or no longer watchable, still
  // shows what it names rather than looking unset.
  const unknownChoice =
    value.connectionId !== '' &&
    connections.data !== null &&
    !watchable.some((c) => c.id === value.connectionId);

  return (
    <fieldset className="storage-event-editor">
      <legend>Storage event</legend>

      <LabelledControl
        label={
          <>
            Connection
            <RequiredMark />
          </>
        }
        hint="A file system, Amazon S3 or Azure Blob storage connection."
      >
        {(id, hintId) => (
          <select
            id={id}
            aria-required="true"
            value={value.connectionId}
            {...f.attrs('connectionId', hintId)}
            onChange={(e) => set({ connectionId: e.target.value })}
          >
            <option value="">
              {connections.loading ? 'Loading connections…' : '— choose a connection —'}
            </option>
            {watchable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({CONNECTION_KIND_LABELS[c.kind]})
              </option>
            ))}
            {unknownChoice && (
              <option value={value.connectionId}>Not found: {value.connectionId}</option>
            )}
          </select>
        )}
      </LabelledControl>
      <FieldError {...f.errorProps('connectionId')} />
      {connections.error !== null && (
        <Status className="page-hint">Could not load connections: {connections.error}</Status>
      )}
      {connections.data !== null && watchable.length === 0 && (
        <Status className="page-hint">
          There is no file system, S3 or Azure Blob connection yet. Add one on the Connections page
          first.
        </Status>
      )}

      <LabelledControl
        label={
          <>
            Folder
            <RequiredMark />
          </>
        }
        hint="The folder to watch, as a path on that connection."
      >
        {(id, hintId) => (
          <input
            id={id}
            type="text"
            aria-required="true"
            value={value.folderPath}
            {...f.attrs('folderPath', hintId)}
            onChange={(e) => set({ folderPath: e.target.value })}
            placeholder="inbox/orders"
            spellCheck={false}
          />
        )}
      </LabelledControl>
      <FieldError {...f.errorProps('folderPath')} />

      <LabelledControl
        label="File name"
        hint="Which files count: * matches any run of characters, ? one."
      >
        {(id, hintId) => (
          <input
            id={id}
            type="text"
            value={value.fileName}
            {...f.attrs('fileName', hintId)}
            onChange={(e) => set({ fileName: e.target.value })}
            placeholder="*.csv"
            spellCheck={false}
          />
        )}
      </LabelledControl>
      <FieldError {...f.errorProps('fileName')} />

      <label>
        <input
          type="checkbox"
          checked={value.recursive}
          onChange={(e) => set({ recursive: e.target.checked })}
        />
        Include subfolders
      </label>

      <LabelledControl
        label="Check every (seconds)"
        hint={`From ${STORAGE_EVENT_POLL_SECONDS.min} seconds to one day.`}
      >
        {(id, hintId) => (
          <input
            id={id}
            type="number"
            min={STORAGE_EVENT_POLL_SECONDS.min}
            max={STORAGE_EVENT_POLL_SECONDS.max}
            value={value.pollSeconds}
            {...f.attrs('pollSeconds', hintId)}
            onChange={(e) => set({ pollSeconds: e.target.value })}
          />
        )}
      </LabelledControl>
      <FieldError {...f.errorProps('pollSeconds')} />

      <p className="page-hint">
        Each new or changed file starts one run. Files already in the folder when the trigger is
        switched on, or when the watch is changed, do not. In the pipeline,{' '}
        <code>${'{trigger.body.fileName}'}</code> and <code>${'{trigger.body.folderPath}'}</code>{' '}
        name the file.
      </p>
      <p className="page-hint">
        Under Skip if running, a file that arrives while a run is going is skipped and does not
        start a run later. Choose Queue to run every file.
      </p>
    </fieldset>
  );
}
