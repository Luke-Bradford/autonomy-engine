import {
  STORAGE_EVENT_CONNECTION_KINDS,
  STORAGE_EVENT_POLL_SECONDS,
  StorageEventConfigSchema,
  type ConnectionKind,
  type ConnectionPublic,
  type StorageEventConfig,
} from '@autonomy-studio/shared';
import { parseWholeNumber, refuseAt, refuseSchema, type Refusal } from './formFields';

/**
 * #1408 OR17 — the PURE half of the storage-event watch editor: the form's
 * strings to a `StorageEventConfig` and back. Validation is delegated to
 * `StorageEventConfigSchema`, so the form refuses what the write boundary
 * refuses, on the control that authors it.
 */
export interface StorageEventFormState {
  /** `''` = no connection chosen. */
  connectionId: string;
  folderPath: string;
  fileName: string;
  recursive: boolean;
  /** Whole seconds as typed; `''` = the default. */
  pollSeconds: string;
}

export const STORAGE_EVENT_FIELDS = [
  'connectionId',
  'folderPath',
  'fileName',
  'pollSeconds',
] as const;
export type StorageEventField = (typeof STORAGE_EVENT_FIELDS)[number];

/** What the error summary calls each control. */
export const STORAGE_EVENT_FIELD_LABELS: Record<StorageEventField, string> = {
  connectionId: 'Connection',
  folderPath: 'Folder',
  fileName: 'File name',
  pollSeconds: 'Check every (seconds)',
};

export function blankStorageEventForm(): StorageEventFormState {
  return {
    connectionId: '',
    folderPath: '',
    fileName: '*',
    recursive: false,
    pollSeconds: String(STORAGE_EVENT_POLL_SECONDS.default),
  };
}

export function storageEventToForm(watch: StorageEventConfig): StorageEventFormState {
  return {
    connectionId: watch.connectionId,
    folderPath: watch.folderPath,
    fileName: watch.fileName,
    recursive: watch.recursive,
    pollSeconds: String(watch.pollSeconds),
  };
}

export type StorageEventConversion =
  { ok: true; storageEvent: StorageEventConfig | null } | Refusal<StorageEventField>;

/**
 * Build the watch from the form, or say why it cannot be. No connection and
 * no folder is NO watch (`null`), which a disabled trigger may save; one
 * without the other is half a watch, refused on the empty control rather than
 * dropped.
 */
export function formToStorageEvent(form: StorageEventFormState): StorageEventConversion {
  const folderPath = form.folderPath.trim();
  if (form.connectionId === '' && folderPath === '') return { ok: true, storageEvent: null };
  if (form.connectionId === '') return refuseAt('connectionId', 'Choose the connection to watch.');
  if (folderPath === '') return refuseAt('folderPath', 'Enter the folder to watch.');
  const poll = parseWholeNumber(form.pollSeconds);
  if (!poll.ok) return refuseAt('pollSeconds', poll.reason);
  const parsed = StorageEventConfigSchema.safeParse({
    connectionId: form.connectionId,
    folderPath,
    fileName: form.fileName.trim() === '' ? undefined : form.fileName.trim(),
    recursive: form.recursive,
    pollSeconds: poll.value,
  });
  if (!parsed.success) return refuseSchema(parsed.error.issues, STORAGE_EVENT_FIELDS);
  return { ok: true, storageEvent: parsed.data };
}

/** A connection a storage event trigger can watch: the kinds the server accepts. */
export function isWatchable(connection: Pick<ConnectionPublic, 'kind'>): boolean {
  return (STORAGE_EVENT_CONNECTION_KINDS as readonly ConnectionKind[]).includes(connection.kind);
}
