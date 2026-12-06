import { and, eq, sql } from 'drizzle-orm';
import {
  type BuildInfo,
  type ReleaseManifest,
  type UpdateProgress,
  type UpdateRequest,
} from '@autonomy-studio/shared';
import { workspaceEvents } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { newId } from '../repo/ids.js';
import type { Db } from '../repo/types.js';
import { appendWorkspaceEvent } from '../repo/workspace-events.js';
import { fetchLatest, type FetchImpl } from './check.js';
import type { InstallLayout } from './layout.js';
import { readRequest, readResult, rollbackAvailable, writeRequest } from './protocol.js';

export interface UpdateServiceDeps {
  db: Db;
  layout: InstallLayout | null;
  build: BuildInfo;
  fetchImpl?: FetchImpl;
  now?: () => Date;
}

export interface UpdateService {
  /** Whether this install has an updater agent to hand a request to. */
  readonly managed: boolean;
  status(ownerId: string): UpdateProgress;
  apply(principalId: string, ownerId: string, version: string): Promise<UpdateRequest>;
  rollback(principalId: string, ownerId: string): UpdateRequest;
}

export function createUpdateService(deps: UpdateServiceDeps): UpdateService {
  const { db, layout, build } = deps;
  const now = deps.now ?? (() => new Date());

  function requireManaged(): InstallLayout {
    if (layout === null) {
      throw new ConflictError(
        'this install is not managed by the updater (STUDIO_HOME is unset), so it cannot update itself',
      );
    }
    return layout;
  }

  /** A request with no result of its own is still in flight. */
  function pendingRequest(l: InstallLayout): UpdateRequest | null {
    const request = readRequest(l);
    if (request === null) return null;
    return readResult(l)?.id === request.id ? null : request;
  }

  function refuseIfPending(l: InstallLayout): void {
    if (pendingRequest(l) !== null) {
      throw new ConflictError('an update is already in progress — wait for it to finish');
    }
  }

  /**
   * One audit event per finished attempt, keyed by the result's own id.
   * Idempotent because status is polled: the check reads the log, not memory, so
   * it also survives a server restart (which an update always causes).
   */
  function ingestResult(l: InstallLayout, ownerId: string): void {
    const result = readResult(l);
    if (result === null) return;
    const seen = db
      .select({ id: workspaceEvents.id })
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.ownerId, ownerId),
          eq(workspaceEvents.type, 'update.completed'),
          sql`json_extract(${workspaceEvents.payload}, '$.updateId') = ${result.id}`,
        ),
      )
      .get();
    if (seen !== undefined) return;
    const requestedBy = readRequest(l);
    appendWorkspaceEvent(db, ownerId, {
      type: 'update.completed',
      updateId: result.id,
      by: requestedBy?.id === result.id ? requestedBy.requestedBy : 'updater',
      action: result.action,
      outcome: result.outcome,
      from: result.from,
      to: result.to,
      message: result.message,
    });
  }

  function hand(
    principalId: string,
    ownerId: string,
    l: InstallLayout,
    action: UpdateRequest['action'],
    to: ReleaseManifest | null,
  ): UpdateRequest {
    const request: UpdateRequest = {
      id: newId('upd'),
      action,
      requestedBy: principalId,
      requestedAt: now().toISOString(),
      from: build.version,
      to,
    };
    // The audit event goes first and in its own transaction: a marker with no
    // record of who asked is the failure to avoid, so if the record cannot be
    // written the marker is never written.
    appendWorkspaceEvent(db, ownerId, {
      type: 'update.requested',
      updateId: request.id,
      action,
      by: principalId,
      from: request.from,
      to: to?.version ?? null,
    });
    writeRequest(l, request);
    return request;
  }

  return {
    managed: layout !== null,

    status(ownerId) {
      if (layout === null) {
        return {
          managed: false,
          phase: 'idle',
          request: null,
          result: null,
          rollbackAvailable: false,
        };
      }
      ingestResult(layout, ownerId);
      const request = readRequest(layout);
      const result = readResult(layout);
      const pending = pendingRequest(layout);
      const phase = pending !== null ? 'pending' : result === null ? 'idle' : result.outcome;
      return {
        managed: true,
        phase,
        request,
        result,
        rollbackAvailable: rollbackAvailable(layout),
      };
    },

    async apply(principalId, ownerId, version) {
      const l = requireManaged();
      refuseIfPending(l);
      const latest = await fetchLatest(build.arch, deps.fetchImpl);
      if (latest === null) {
        throw new ConflictError('could not reach the release feed, so the update was not started');
      }
      if (latest.info.version !== version) {
        throw new ConflictError(
          `${version} is not the latest release (${latest.info.version}); refresh and try again`,
        );
      }
      if (latest.info.arch !== build.arch) {
        throw new ConflictError(
          `the release is built for ${latest.info.arch} but this install is ${build.arch}; refusing to install something that will not boot`,
        );
      }
      if (latest.release === null) {
        throw new ConflictError(
          `release ${version} publishes no checksum or download address, so it cannot be applied from here — update by hand`,
        );
      }
      return hand(principalId, ownerId, l, 'apply', latest.release);
    },

    rollback(principalId, ownerId) {
      const l = requireManaged();
      refuseIfPending(l);
      if (!rollbackAvailable(l)) {
        throw new ConflictError('there is no previous version to roll back to');
      }
      return hand(principalId, ownerId, l, 'rollback', null);
    },
  };
}
