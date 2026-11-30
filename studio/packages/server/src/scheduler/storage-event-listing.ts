import {
  connectionNotReadyReason,
  GET_METADATA_ACTIVITY_TYPE,
  STORAGE_EVENT_CONNECTION_KINDS,
  type ConnectionKind,
} from '@autonomy-studio/shared';
import type { ConnectorRegistry } from '../connectors/registry.js';
import { getConnection } from '../repo/connections.js';
import type { Db } from '../repo/types.js';
import { readConnectionSecret } from '../secrets/connection-secret.js';
import type { FolderListing, ListedFile, ListFolder } from './storage-event.js';

/**
 * #1408 OR17 — a storage-event watch's folder, listed by the connection's own
 * Get metadata (Exists and Child items, files only), so `fs`, `s3` and
 * `azure_blob` share one listing path: the walk, the wildcard, Include
 * subfolders and the entry cap are the activity's.
 *
 * The connection is checked as a run's would be: it must still be the
 * trigger owner's (the write route checked it once, but a connection can be
 * deleted and its id is all the trigger holds), of a kind that can be watched,
 * enabled, and holding its secret.
 *
 * A folder that does not exist yet lists as empty, so a watch set up before
 * its folder exists still takes a baseline and fires for what arrives.
 */
export function createAdapterFolderLister(deps: {
  db: Db;
  registry: ConnectorRegistry;
  masterKey: Uint8Array;
}): ListFolder {
  return async (trigger, signal): Promise<FolderListing> => {
    const cfg = trigger.storageEvent;
    const connection = getConnection(deps.db, cfg.connectionId);
    if (connection === null || connection.ownerId !== trigger.ownerId) {
      return { ok: false, error: `connection '${cfg.connectionId}' was not found` };
    }
    if (!(STORAGE_EVENT_CONNECTION_KINDS as readonly ConnectionKind[]).includes(connection.kind)) {
      return { ok: false, error: `a '${connection.kind}' connection cannot be watched` };
    }
    const notReady = connectionNotReadyReason(connection);
    if (notReady !== null) {
      return {
        ok: false,
        error:
          notReady === 'disabled'
            ? `connection '${connection.name}' is disabled`
            : `connection '${connection.name}' is missing its secret`,
      };
    }
    const adapter = deps.registry.get(connection.kind);
    if (adapter === undefined) {
      return { ok: false, error: `no adapter for '${connection.kind}' connections` };
    }
    const read = await readConnectionSecret(deps.db, deps.masterKey, connection.secretRef);
    if (!read.ok) {
      return { ok: false, error: `connection '${connection.name}' secret could not be read` };
    }

    const events = adapter.runActivity(
      {
        runId: `storage-poll:${trigger.id}`,
        nodeId: trigger.id,
        attemptId: 'poll',
        activityType: GET_METADATA_ACTIVITY_TYPE,
        input: {
          path: cfg.folderPath,
          fieldList: ['exists', 'childItems'],
          childFilter: cfg.fileName,
          childType: 'files',
          recursive: cfg.recursive,
        },
        connectionConfig: connection.config,
        signal,
      },
      read.secret,
    );
    for await (const event of events) {
      if (event.type === 'failed') return { ok: false, error: event.error };
      if (event.type === 'notReady') return { ok: false, error: event.reason };
      if (event.type !== 'succeeded') continue;
      const { exists, childItems } = event.outputs;
      if (exists === false) return { ok: true, files: [] };
      if (!Array.isArray(childItems)) {
        return { ok: false, error: 'the listing returned no child items' };
      }
      return { ok: true, files: childItems.flatMap(toListedFile) };
    }
    return { ok: false, error: 'the listing ended without an answer' };
  };
}

function toListedFile(item: unknown): ListedFile[] {
  if (typeof item !== 'object' || item === null) return [];
  const { name, type, size, lastModified } = item as Record<string, unknown>;
  if (type !== 'file' || typeof name !== 'string' || typeof lastModified !== 'string') return [];
  return [{ name, size: typeof size === 'number' ? size : null, lastModified }];
}
