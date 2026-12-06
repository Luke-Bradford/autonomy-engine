import {
  BuildInfoSchema,
  UpdateProgressSchema,
  UpdateStatusSchema,
  type BuildInfo,
  type UpdateProgress,
  type UpdateStatus,
} from '@autonomy-studio/shared';
import { apiFetch } from './client';

/**
 * The running build's identity. Parsed through the SAME shared schema the server
 * validates against, exactly as the other clients in this directory do — a
 * contract check between the two halves, not a formality.
 */
export function getVersion(signal?: AbortSignal): Promise<BuildInfo> {
  return apiFetch('/api/version', { schema: BuildInfoSchema, signal });
}

/** Compares the running build against the published one. See `UpdateStatusSchema`
 * for why `latest: null` and `updateAvailable: false` are deliberately distinct. */
export function getUpdateStatus(signal?: AbortSignal): Promise<UpdateStatus> {
  return apiFetch('/api/update/available', { schema: UpdateStatusSchema, signal });
}

/** Progress of the last update or rollback request, polled while one runs. */
export function getUpdateProgress(signal?: AbortSignal): Promise<UpdateProgress> {
  return apiFetch('/api/update/status', { schema: UpdateProgressSchema, signal });
}

/**
 * Ask the updater agent to install `version`. The server answers 202 and does
 * nothing else — the agent replaces the install and restarts the service, so the
 * caller polls `getUpdateProgress` rather than waiting on this.
 */
export async function applyUpdate(version: string): Promise<void> {
  await apiFetch('/api/update/apply', { method: 'POST', body: { version } });
}

/** Ask the updater agent to restore the previous version. */
export async function rollbackUpdate(): Promise<void> {
  await apiFetch('/api/update/rollback', { method: 'POST' });
}
